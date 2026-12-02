import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "./server/paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { GoalRecord, GoalSpec, WorkflowRun } from "./shared/model";
import { stateSettings } from "./shared/settings";
import { goalSnapshotRpc } from "./shared/snapshot";
import { goalSidebarCountRpc } from "./shared/sidebar";
import { goalCreateRpc, goalAnswerRpc, goalConfirmRpc, goalActionRpc, goalProposeRpc, goalQuestionnaireRpc, goalQuestionnaireDraftRpc, riskApprovalRpc } from "./shared/rpc";
import { settingsReadRpc, settingsSaveRpc } from "./shared/settings-rpc";
import { readSnapshot } from "./server/snapshot";
import { readSidebarCount } from "./server/sidebar";
import { StateStore, resolveStateDir } from "./server/state/store";
import { migrateLegacyState } from "./server/state/migrations";
import { migrateWorkspaceState } from "./server/state/workspace-migration";
import { GoalService } from "./server/goals/service";
import { buildClarificationPrompt, buildUnderstandingPrompt, parseClarificationResponse, validateQuestionnaireAnswers } from "./server/goals/clarification";
import { transitionGoal } from "./server/goals/lifecycle";
import { Scheduler } from "./server/scheduler";
import { PaseoExecutor } from "./server/execution/paseo";
import { WorkflowPipeline } from "./server/execution/pipeline";
import { Verifier } from "./server/verification/verifier";
import { GitDelivery, GitHubDelivery } from "./server/delivery";
import { RsiScanCoordinator } from "./server/rsi/coordinator";
import { NightlyRunner, localDateKey } from "./server/learning/nightly";
import { recoverState, type RecoveryDeliveries } from "./server/recovery";
import { readSource } from "./server/intake/source";
import { createBootGate } from "./server/boot-gate";
import { runAgentPrompt } from "./server/execution/wait";
import { DomainError } from "./server/errors";
import { RsiPolicySchema, RsiOpportunitySchema, rsiOwnerId } from "./shared/rsi-model";
import { AnalysisEngine, type AnalyzeDimensionInput, type DimensionAnalysis } from "./server/rsi/analysis";
import { OpportunityService } from "./server/rsi/opportunities";
import { ProjectRsiService } from "./server/rsi/service";
import { MemoryStore } from "./server/memory/store";
import { MaintenanceRunner } from "./server/memory/maintenance";
import { RsiMaintenanceScheduler } from "./server/rsi/scheduler";
import { formatMemoryContext, retrieveMemories } from "./server/memory/retrieval";
import { registerRsiApi, type RsiApiServices } from "./server/rsi-api";
import { createReadOnlyDirectorySnapshot, createReadOnlySnapshot } from "./server/rsi/workspace";
import { MemoryIngestionService } from "./server/memory/ingestion";
import { PaseoWorkspaceResolver } from "./server/workspaces/resolver";
import { WorkspaceRegistry } from "./server/workspaces/registry";
import { degradedWorkspaceSummary, registerWorkspaceApi, WORKSPACE_RESOLVE_OUTAGE_REASON, type WorkspaceApiServices } from "./server/workspaces/api";
import { registerMigrationApi, type MigrationApiServices } from "./server/workspaces/migration-api";
import { requireWorkspaceRecord } from "./server/workspaces/ownership";
import { workspaceStateKey } from "./server/workspaces/key";
import { WorkspaceDefaultsSchema, type WorkspaceConfig, type WorkspaceDefaults, type WorkspaceSummary } from "./shared/workspace";
import { composeHostSettings, hostSettingsRevision, HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID, mergeOverlay, normalizeOverlay, reconcileOverlay, stableStringify, type HostSettingsOverlay } from "./server/host-settings";

async function runPrompt(paseo: PaseoApi, input: { cwd: string; provider: string; title: string; prompt: string; modeId?: string; signal?: AbortSignal }): Promise<string> {
  const agent = await paseo.agents.create({ cwd: input.cwd, title: input.title, background: true, config: { provider: input.provider, ...(input.modeId ? { modeId: input.modeId } : {}) }, prompt: input.prompt });
  return runAgentPrompt(agent, input.signal);
}

async function analyzeWithAgent(paseo: PaseoApi, input: AnalyzeDimensionInput): Promise<DimensionAnalysis> {
  const analysisMode = input.analysisMode ?? "git";
  const snapshot = analysisMode === "directory"
    ? await createReadOnlyDirectorySnapshot(input.workspace.repoPath)
    : await createReadOnlySnapshot(input.workspace.repoPath, input.workspace.baseBranch);
  let modeId: string | undefined;
  try {
    const modes = await paseo.providers.listModes(input.workspace.provider, { cwd: snapshot.cwd });
    modeId = modes.modes?.find((mode) => /read|plan|ask|observe/i.test(`${mode.id} ${mode.label} ${mode.description ?? ""}`))?.id;
  } catch { /* provider mode discovery is optional */ }
  let text: string;
  try {
    text = await runPrompt(paseo, {
      cwd: snapshot.cwd, provider: input.workspace.provider, title: `RSI ${input.dimension} review`, modeId, signal: input.signal,
      prompt: `Perform a read-only ${input.dimension} review for workspace ${input.workspace.workspaceId}. Read AGENTS.md, LESSONS.md, goals, runs, evidence, ${analysisMode === "git" ? "Git history, " : ""}CI/issues/docs and available metrics. Do not modify files. Return only JSON {summary,opportunities,unavailable}. Each opportunity must include title,summary,evidence:[{kind,ref,summary}],acceptance:[{id,description,kind,command}],paths,risk,confidence,value,urgency,effort,goalAlignment,dependencies. Return [] when evidence is insufficient. Baseline SHA: ${input.headSha ?? "not applicable"}. Goals: ${JSON.stringify(input.goals.map((goal) => ({ id: goal.id, title: goal.spec?.title, status: goal.status, revision: goal.revision })))}`,
    });
    await snapshot.assertOriginalUnchanged();
  } finally {
    await snapshot.cleanup();
  }
  const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as { summary?: unknown; opportunities?: unknown; unavailable?: unknown };
  const now = new Date().toISOString();
  const type = input.dimension === "feature" ? "feature" : input.dimension === "dependencies" ? "dependency" : input.dimension === "goal-progress" ? "maintenance" : input.dimension;
  const opportunities = [];
  const unavailable = Array.isArray(parsed.unavailable) ? parsed.unavailable.filter((item): item is string => typeof item === "string") : [];
  for (const raw of Array.isArray(parsed.opportunities) ? parsed.opportunities : []) {
    if (!raw || typeof raw !== "object") continue;
    const value = raw as Record<string, unknown>;
    const fingerprint = createHash("sha256").update(JSON.stringify([input.workspace.workspaceId, input.dimension, String(value.title ?? ""), value.paths ?? []])).digest("hex");
    const candidate = RsiOpportunitySchema.safeParse({
      schemaVersion: 1, id: `opportunity_${randomUUID()}`, workspaceId: input.workspace.workspaceId, dimension: input.dimension, type,
      title: value.title, summary: value.summary, evidence: value.evidence, acceptance: value.acceptance ?? [], suggestedAcceptance: value.suggestedAcceptance ?? [],
      paths: value.paths ?? [], risk: value.risk ?? "medium", confidence: value.confidence ?? 0.5, value: value.value ?? 0.5,
      urgency: value.urgency ?? 0.5, effort: value.effort ?? 0.5, goalAlignment: value.goalAlignment ?? 0.5,
      dependencies: value.dependencies ?? [], baselineSha: input.headSha, goalRevision: value.goalRevision, evidenceAt: now,
      fingerprint, createdBy: "goal-agent", createdAt: now, updatedAt: now,
    });
    if (candidate.success) opportunities.push(candidate.data); else unavailable.push(`Invalid opportunity: ${candidate.error.message}`);
  }
  return { dimension: input.dimension, summary: typeof parsed.summary === "string" ? parsed.summary : "Review completed", opportunities, unavailable };
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(stateSettings);
  /**
   * Teardown for the current boot's Scheduler. A settings-save re-boot must run this before
   * starting a new Scheduler, or the previous one keeps ticking against a stale store.
   */
  let cleanup: () => void | Promise<void> = () => {};
  /** Native settings subscription teardown; lives for the plugin's lifetime, not per boot. */
  let settingsUnsubscribe: (() => void | Promise<void>) | null = null;
  let store: StateStore | null = null;
  let goals: GoalService | null = null;
  let paseo: PaseoApi | null = null;
  let workspaceResolver: PaseoWorkspaceResolver | null = null;
  let workspaceRegistry: WorkspaceRegistry | null = null;

  /**
   * Host settings overlay written by the Host settings form; see `server/host-settings.ts` for the
   * composition rules, the native-change reconciliation, and the `stateDir` invariant. Host runtime
   * values and the canonical `workspaceDefaults` live in the overlay; the deprecated top-level
   * single-project policy in the native settings schema is never written from the form.
   */
  /**
   * Last native values seen by a Host settings read or by the settings subscription. The
   * subscription reconciles eagerly so a native edit takes effect without waiting for the next read.
   */
  let lastNativeValues: Record<string, unknown> = {};

  const readOverlay = async (native: Record<string, unknown>): Promise<HostSettingsOverlay> =>
    normalizeOverlay(store ? await store.read(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID) : null, native);

  /**
   * Reads the native settings document and reconciles the overlay against it: an overlay key whose
   * native counterpart changed since the overlay was written is dropped so the newer native edit
   * wins instead of being shadowed forever. Reconciliation runs on every read, not only on the
   * subscription, so a native change made while the plugin was stopped is also picked up.
   */
  const loadHostSettings = async (): Promise<{ native: Record<string, unknown>; overlay: HostSettingsOverlay; values: Record<string, unknown> }> => {
    const state = await settings.read();
    if (state.status !== "ready") throw new DomainError("INVALID_INPUT", state.error);
    const native = state.values as Record<string, unknown>;
    lastNativeValues = native;
    const stored = await readOverlay(native);
    const { overlay, changed } = reconcileOverlay(stored, native);
    if (changed && store) await store.write(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID, overlay);
    const values = composeHostSettings(native, overlay);
    values.workspaceDefaults = WorkspaceDefaultsSchema.parse(values.workspaceDefaults ?? {});
    return { native, overlay, values };
  };

  /**
   * Host settings as the form sees them: native values with the reconciled overlay applied, and
   * `workspaceDefaults` always present as the canonical defaults object.
   */
  const requireHostSettings = async (): Promise<Record<string, unknown>> => (await loadHostSettings()).values;

  /** Host defaults for newly bound Workspaces, read through the reconciled Host settings. */
  const hostWorkspaceDefaults = async (fallback: unknown): Promise<WorkspaceDefaults> => {
    const { overlay } = await loadHostSettings();
    return WorkspaceDefaultsSchema.parse(overlay.values.workspaceDefaults ?? fallback ?? {});
  };

  let settingsSubscribed = false;
  const subscribeToNativeSettingsOnce = () => {
    if (settingsSubscribed) return;
    // Reconciliation also runs on every Host settings read, so a host that does not deliver
    // settings events still converges — the subscription only makes it immediate.
    if (typeof settings.subscribe !== "function") return;
    const unsubscribe = settings.subscribe(async (state) => {
      if (state.status !== "ready") return;
      const native = state.values as Record<string, unknown>;
      const previous = lastNativeValues;
      lastNativeValues = native;
      if (!store || stableStringify(previous) === stableStringify(native)) return;
      const stored = await readOverlay(native);
      const { overlay, changed } = reconcileOverlay(stored, native);
      if (changed) await store.write(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID, overlay);
    });
    settingsSubscribed = true;
    settingsUnsubscribe = unsubscribe;
  };

  const requireState = (): { store: StateStore; goals: GoalService } => {
    // `stateDir` is the only required Host setting: project identity is the Paseo Workspace, so
    // there is no repository path to configure here.
    if (!store || !goals) throw new DomainError("STATE_DIR_REQUIRED", "Configure stateDir in plugin settings");
    return { store, goals };
  };

  /**
   * Loads the persisted Workspace binding for a scoped Goal RPC. Unknown (never-bound) Workspace
   * IDs fail as NOT_FOUND; resolution through Paseo is not required here because binding already
   * validated the Workspace through `WorkspaceRegistry.select`.
   */
  const requireWorkspaceConfig = async (workspaceId: string): Promise<WorkspaceConfig> => {
    const config = workspaceRegistry ? await workspaceRegistry.get(workspaceId) : null;
    if (!config) throw new DomainError("NOT_FOUND", `Unknown workspace: ${workspaceId}`);
    return config;
  };

  /**
   * Gate for new work (controller ruling): no new Goals, scans, or execution start on a paused
   * Workspace, on a non-active (archived/missing/inaccessible) Workspace, or while Paseo is
   * unreachable — those Workspaces stay read-only for history. Existing Goal mutations on paused
   * Workspaces remain available for stop/recovery and do not go through this gate.
   */
  const requireActiveWorkspace = async (workspaceId: string): Promise<WorkspaceConfig> => {
    const config = await requireWorkspaceConfig(workspaceId);
    if (config.paused) throw new DomainError("INVALID_INPUT", `Workspace is paused and cannot start new work: ${workspaceId}`);
    const resolved = workspaceResolver ? await workspaceResolver.resolve(workspaceId).catch(() => null) : null;
    if (!resolved || resolved.summary.status !== "active") {
      throw new DomainError("INVALID_INPUT", `Workspace is not active (${resolved?.summary.status ?? "unreachable"}): ${workspaceId}`);
    }
    return config;
  };

  /**
   * Register-once guards (controller ruling): settings save/reload re-runs `boot()`, but RPC
   * handlers must be registered exactly once per plugin lifetime. The handlers resolve the
   * latest boot's services lazily, so a re-boot swaps in fresh stores without re-registering.
   */
  let workspaceApiServices: WorkspaceApiServices | null = null;
  let rsiApiServices: RsiApiServices | null = null;
  let migrationApiServices: MigrationApiServices | null = null;
  const registeredRpcs = new Set<string>();
  /**
   * Lazy service resolution for an already-registered handler. Handlers are registered before the
   * rest of `boot()` finishes, so a call can land while the services it needs are still being
   * built. Those calls await the boot gate instead of failing with the misleading
   * `STATE_DIR_REQUIRED`; only a boot that genuinely never produced services — no state directory
   * configured, or no SDK context yet — still reports that.
   */
  const awaitServices = async <T>(read: () => T | null): Promise<T> => {
    const immediate = read();
    if (immediate) return immediate;
    bootGate.attach();
    await bootGate.done();
    const resolved = read();
    if (!resolved) throw new DomainError("STATE_DIR_REQUIRED", "Configure stateDir in plugin settings");
    return resolved;
  };
  /**
   * Registration is guarded per RPC name, not per API group. If a later handler in a group throws,
   * the next boot retries the missing names without re-registering the earlier successful ones.
   */
  const registerApisOnce = () => {
    registerWorkspaceApi(server, () => awaitServices(() => workspaceApiServices), registeredRpcs);
    registerMigrationApi(server, () => awaitServices(() => migrationApiServices), registeredRpcs);
    registerRsiApi(server, () => awaitServices(() => rsiApiServices), registeredRpcs);
  };

  /**
   * The boot preamble every SDK-context-bearing handler needs, in one place.
   *
   * Both halves are load-bearing and order-dependent. `paseo` must be captured *before* gating:
   * `boot()` returns a successful no-op while `paseo` is null, and the gate caches that resolved
   * promise — so a handler that gated first would wedge Workspace/RSI registration until the next
   * settings save (the cold-daemon hazard). Gating second means the handler body only runs once
   * boot has produced its services.
   */
  const gated = async (context: { paseo: PaseoApi }): Promise<void> => {
    paseo ??= context.paseo;
    bootGate.attach();
    await bootGate.done();
  };

  server.handle(goalSnapshotRpc, async (input, context) => {
    await gated(context);
    const state = await settings.read();
    const dir = state.status === "ready" ? resolveStateDir(String(state.values.stateDir)) : resolveStateDir();
    // Phase 4: every snapshot is Workspace-scoped. The summary is display metadata only — a Paseo
    // outage must never block reading locally stored Workspace history, so a failed resolve
    // degrades to the persisted binding (or null) rather than failing the read.
    const workspace = await workspaceSummaryFor(input.workspaceId);
    // RSI policy is Workspace-owned (the deprecated Host-level `rsiPolicy` is no longer read), so
    // the snapshot echoes the selected Workspace's own policy. An unbound Workspace has none yet,
    // and `readSnapshot` falls back to the schema default.
    const config = workspaceRegistry ? await workspaceRegistry.get(input.workspaceId) : null;
    return readSnapshot({
      stateDir: dir,
      globalMemoryDir: state.status === "ready" ? String(state.values.globalMemoryDir ?? "") || undefined : undefined,
      rsiPolicy: config?.rsiPolicy,
      workspaceId: input.workspaceId,
      workspace,
    });
  });

  server.handle(goalSidebarCountRpc, async (_input, context) => {
    await gated(context);
    return readSidebarCount(requireState().store);
  });

  /**
   * Read-only Workspace summary for the snapshot echo: resolver summary with the persisted
   * config's `configured`/`paused` overlay, degraded to the persisted binding when Paseo is
   * unreachable so scoped history stays readable during an outage.
   */
  const workspaceSummaryFor = async (workspaceId: string): Promise<WorkspaceSummary | null> => {
    if (!workspaceResolver || !workspaceRegistry) return null;
    const config = await workspaceRegistry.get(workspaceId);
    try {
      const resolved = await workspaceResolver.resolve(workspaceId);
      return config ? { ...resolved.summary, configured: true, paused: config.paused } : resolved.summary;
    } catch {
      return config ? degradedWorkspaceSummary(config, WORKSPACE_RESOLVE_OUTAGE_REASON) : null;
    }
  };

  server.handle(settingsReadRpc, async (_input, context) => {
    await gated(context);
    const values = await requireHostSettings();
    return { revision: hostSettingsRevision(values), values };
  });

  server.handle(settingsSaveRpc, async (input, context) => {
    // Boot must complete *before* the overlay is read: `loadHostSettings` reads through `store`, so
    // reading pre-boot would see no overlay and report a spurious stale revision against an
    // existing one.
    await gated(context);
    const { native, overlay, values: current } = await loadHostSettings();
    if (input.revision !== hostSettingsRevision(current)) throw new DomainError("INVALID_INPUT", "Settings changed elsewhere; reload before saving");
    // `stateDir` is native-authoritative (see server/host-settings.ts): the submitted value only
    // echoes what the form displayed, and the store root is still decided by the native document.
    const root = resolveStateDir(String(native.stateDir ?? "")) || resolveStateDir(input.values.stateDir);
    if (!root) throw new DomainError("STATE_DIR_REQUIRED", "Configure a state directory");
    if (store && root !== store.root) throw new DomainError("INVALID_INPUT", "stateDir changes require a daemon restart and plugin settings command");
    const active = store ?? new StateStore(root);
    if (!store) {
      await migrateLegacyState(root);
      store = active;
      goals = new GoalService({ store });
    }
    // The Host form writes Host runtime settings and the canonical `workspaceDefaults` only. The
    // deprecated top-level single-project policy (`projectId`, `repoPath`, `provider`,
    // `automationMode`, `rsiPolicy`, `paused`, …) is never written from here: per-Workspace policy
    // and pause belong to the Workspace settings RPCs, and the contract's strict values schema
    // rejects those fields before the handler runs. The save merges into the overlay rather than
    // replacing it, so a form submitting a subset never discards other plugin-owned keys.
    await active.write(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID, mergeOverlay(overlay, input.values, native));
    bootGate.reset();
    bootGate.attach();
    await bootGate.done();
    const values = await requireHostSettings();
    return { revision: hostSettingsRevision(values), values };
  });

  server.handle(goalCreateRpc, async (input) => {
    const { goals: service } = requireState();
    // Creation targets a bound, active, unpaused Workspace (controller ruling); the config also
    // supplies the resolved directory for source intake. Paused/non-active Workspaces are
    // read-only for history and can never start new Goals.
    const workspace = await requireActiveWorkspace(input.workspaceId);
    const source = input.source && input.source.kind !== "manual" ? await readSource(input.source, (argv) => runGitHub(argv, workspace.repoPath).then((result) => { if (result.exitCode !== 0) throw new Error(result.stderr); return result.stdout; })) : null;
    const goal = await service.create({ workspaceId: input.workspaceId, source: input.source, rawInput: source ? `${input.rawInput}\n\nSource: ${source.title}\n${source.url ?? ""}\n${source.text}`.trim() : input.rawInput });
    void clarify(goal);
    return goal;
  });
  server.handle(goalAnswerRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    await requireActiveWorkspace(input.workspaceId);
    const goal = await service.answerClarification(input.goalId, input.answer);
    await clarify(goal);
    return goal;
  });
  server.handle(goalQuestionnaireRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    await requireActiveWorkspace(input.workspaceId);
    const goal = await service.get(input.goalId);
    if (!goal.questionnaire) throw new DomainError("INVALID_TRANSITION", "Questionnaire is not ready");
    validateQuestionnaireAnswers(goal.questionnaire, input.answers);
    await service.saveQuestionnaireAnswers(input.goalId, input.answers);
    const claimed = await clarify(goal, input.answers);
    if (!claimed) throw new DomainError("GOAL_CHANGED", "Clarification is already running; reload before submitting again");
    return service.get(input.goalId);
  });
  server.handle(goalQuestionnaireDraftRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    return service.saveQuestionnaireDraft(input.goalId, input.answers);
  });
  server.handle(goalConfirmRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    return service.confirm(input.goalId, input.spec, "paseo-client", undefined, { restatement: input.restatement ?? input.spec.title, assumptions: input.assumptions ?? [] });
  });
  server.handle(goalProposeRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    return service.propose(input.goalId, input.spec);
  });
  server.handle(goalActionRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    if (input.action === "pause") return service.pause(input.goalId);
    if (input.action === "resume") return service.resume(input.goalId);
    if (input.action === "cancel") return service.cancel(input.goalId);
    if (input.action === "reject") return service.reject(input.goalId);
    return service.requestChanges(input.goalId);
  });
  server.handle(riskApprovalRpc, async (input) => {
    const { store: state, goals: service } = requireState();
    await requireWorkspaceRecord(state, "goals", input.goalId, input.workspaceId);
    if (input.decision === "approve") await requireActiveWorkspace(input.workspaceId);
    const goal = await service.approveRisk(input.goalId, input.decision, input.reason);
    if (goal.status === "clarifying" && goal.questionnaire && goal.questionnaireAnswers.length) await clarify(goal, goal.questionnaireAnswers);
    else if (goal.status === "clarifying") void clarify(goal);
    return goal;
  });

  async function clarify(initial: GoalRecord, answers?: GoalRecord["questionnaireAnswers"]): Promise<boolean> {
    if (!store) return false;
    // Legacy ownerless Goals and observe-mode Workspaces never launch clarification Agents.
    const bound = initial.workspaceId && workspaceRegistry ? await workspaceRegistry.get(initial.workspaceId) : null;
    if (!bound || bound.automationMode === "observe") return false;
    const requestId = randomUUID();
    const phase = answers ? "understanding" as const : "generating" as const;
    const claimed = await store.compareAndSwap<GoalRecord>("goals", initial.id, (current) => current?.status === "clarifying" && current?.clarificationPhase !== "generating" && current?.clarificationPhase !== "understanding", { ...initial, clarificationPhase: phase, clarificationRequestId: requestId });
    if (!claimed) return false;
    // Clarification launches an Agent, so prove the Workspace is still active/unpaused immediately
    // before creation. This second check covers a pause/archive that raced the handler's gate.
    const config = await requireActiveWorkspace(initial.workspaceId!).catch(() => null);
    if (!config || config.automationMode === "observe") {
      const current = await store.read<GoalRecord>("goals", initial.id);
      if (current?.clarificationRequestId === requestId) {
        await store.compareAndSwap<GoalRecord>("goals", initial.id, (stored) => stored?.clarificationRequestId === requestId, {
          ...current,
          clarificationPhase: initial.clarificationPhase ?? "idle",
          clarificationRequestId: undefined,
        });
      }
      return false;
    }
    try {
      const source = { ...initial, questionnaireAnswers: answers ?? initial.questionnaireAnswers, clarificationPhase: phase, clarificationRequestId: requestId };
      const understanding = Boolean(answers && source.questionnaire);
      const output = await runPrompt(paseo!, { cwd: config.repoPath, provider: config.provider, title: `Clarify ${initial.id}`, prompt: understanding ? buildUnderstandingPrompt(source, source.questionnaire!) : buildClarificationPrompt(source, config.repoPath) });
      const response = parseClarificationResponse(output);
      const current = await store.read<GoalRecord>("goals", initial.id);
      if (!current || current.clarificationRequestId !== requestId || ["awaiting-confirmation", "rejected", "canceled"].includes(current.status)) return true;
      if (response.kind === "proposal") {
        const next = transitionGoal(current, { type: "set", status: "awaiting-confirmation" });
        next.pendingSpec = response.spec;
        next.goalUnderstanding = { restatement: response.restatement, spec: response.spec, assumptions: response.assumptions };
        const committed = await store.compareAndSwap<GoalRecord>("goals", initial.id, (stored) => stored?.status === "clarifying" && stored.clarificationRequestId === requestId, {
          ...next,
          clarificationPhase: "ready",
          restatement: response.restatement,
          assumptions: response.assumptions,
          clarificationMessages: [...(current.clarificationMessages ?? []), { id: randomUUID(), role: "agent", text: response.restatement, at: new Date().toISOString(), specRevision: current.specRevision }],
        });
        if (committed) await store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "goal-agent", action: "goal.propose", goalId: initial.id, result: "ok", details: { assumption: "Proposal awaits explicit user confirmation" } });
      } else if (response.kind === "questions") {
        await store.compareAndSwap<GoalRecord>("goals", initial.id, (stored) => stored?.status === "clarifying" && stored.clarificationRequestId === requestId, {
          ...current,
          clarificationPhase: "answering",
          clarificationQuestions: response.questions,
          clarificationMessages: [...(current.clarificationMessages ?? []), { id: randomUUID(), role: "agent", text: response.questions.join("\n"), at: new Date().toISOString(), specRevision: current.specRevision }],
        });
      } else {
        if (understanding) throw new DomainError("INVALID_SPEC", "Understanding must return a proposal, not another questionnaire");
        await store.compareAndSwap<GoalRecord>("goals", initial.id, (stored) => stored?.status === "clarifying" && stored.clarificationRequestId === requestId, {
          ...current, questionnaire: response.questionnaire, questionnaireAnswers: [], clarificationPhase: "answering",
          clarificationMessages: [...(current.clarificationMessages ?? []), { id: randomUUID(), role: "agent", text: `Questionnaire: ${response.questionnaire.questions.map((question) => `${question.id}: ${question.title}`).join(" | ")}`, at: new Date().toISOString(), specRevision: current.specRevision }],
        });
      }
    } catch (error) {
      const goal = await goals!.get(initial.id);
      const blocked = transitionGoal(goal, { type: "block", reason: String(error) });
      blocked.clarificationPhase = "blocked";
      await store.compareAndSwap<GoalRecord>("goals", initial.id, (stored) => stored?.status === "clarifying" && stored.clarificationRequestId === requestId, blocked);
    }
    return true;
  }

  async function boot(): Promise<void> {
    if (!paseo) return;
    const state = await settings.read();
    if (state.status !== "ready") return;
    // A settings save re-runs boot(): tear down the previous boot's Scheduler first, or it keeps
    // ticking against a stale store alongside the new one.
    await cleanup();
    cleanup = () => {};
    subscribeToNativeSettingsOnce();
    const root = resolveStateDir(String(state.values.stateDir)) || store?.root || "";
    if (!root) return;
    // `stateDir` is the only gate left: with a state directory, a fresh install can list and select
    // Workspaces immediately. (Phase 4 removed the legacy `repoPath` early-return the Workspace API
    // registration used to have to be ordered ahead of.)
    await migrateLegacyState(root);
    store = new StateStore(root);
    goals = new GoalService({ store });
    // Host runtime values come from the plugin settings schema with the Host settings form's
    // overlay applied, so a Host save takes effect on the next boot without rewriting the
    // deprecated top-level single-project policy.
    const host = await requireHostSettings();
    workspaceResolver = new PaseoWorkspaceResolver({ paseo: paseo!, defaultBranch: String(host.defaultBranch || "main") });
    workspaceRegistry = new WorkspaceRegistry({ store, resolver: workspaceResolver, defaults: await hostWorkspaceDefaults(state.values.workspaceDefaults) });
    // Register-once: handlers resolve these services lazily; a re-boot only swaps the references.
    workspaceApiServices = { registry: workspaceRegistry, resolver: workspaceResolver };
    migrationApiServices = { store, registry: workspaceRegistry };
    registerApisOnce();
    // Workspace migration runs on every boot: it is idempotent, backs the state directory up only
    // when something actually changes, and never guesses an ambiguous owner. A failure (most often
    // an unreachable Paseo) must not wedge boot — the records stay legacy and read-only, and the
    // migration status RPC still reports the last journal.
    try {
      await migrateWorkspaceState({ store, paseo: paseo!, root });
    } catch (error) {
      await store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "system", action: "migration.workspace", result: "failed", details: { reason: String(error) } });
    }
    // Phase 4: the legacy single-project runtime is gone. Host-level `projectId`/`repoPath` are no
    // longer identity inputs and the `projects` collection is never written — it is read *only* by
    // the Workspace migration above, which needs each legacy owner's `repoPath` to match it against
    // a Paseo Workspace. Existing records therefore stay on disk untouched.
    const workspaceDefaults = WorkspaceDefaultsSchema.parse(host.workspaceDefaults ?? {});
    const hostTrustedCommands = (host.trustedVerificationCommands as string[][] | undefined) ?? [];
    const globalMemoryDir = String(host.globalMemoryDir ?? "");
    const memoryStore = new MemoryStore({ projectStore: store, globalStore: globalMemoryDir ? new StateStore(globalMemoryDir) : undefined });
    const memoryIngestion = new MemoryIngestionService({ store, memoryStore });
    const executor = new PaseoExecutor({ paseo: paseo!, memoryContext: async (workspaceId) => {
      // Memory retrieval is Workspace-scoped: a run only sees its own Workspace's project
      // memory plus Host-level global memory (read-only or propose per settings).
      const memories = await retrieveMemories({ store: memoryStore, workspaceId, globalMemoryMode: (host.globalMemoryMode as "off" | "read-only" | "propose" | undefined) ?? "read-only" });
      return formatMemoryContext(memories);
    }, isStopped: async (goalId) => {
      const goal = await store!.read<GoalRecord>("goals", goalId);
      return !goal || ["paused", "canceled", "rejected"].includes(goal.status);
    }, notifier: async (notice) => {
      await store!.appendEvent({ schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "goal-agent", action: "agent.notification", goalId: notice.goalId, result: "sent", details: { title: notice.title, body: notice.body } });
    } });
    const verifier = new Verifier({ isCommandAllowed: (argv) => (hostTrustedCommands).some((allowed) => JSON.stringify(allowed) === JSON.stringify(argv)) });
    const reviewer = async ({ cwd, run }: { goal: GoalRecord; run: WorkflowRun; cwd: string }) => {
      const workspace = run.ownerWorkspaceId && workspaceRegistry ? await workspaceRegistry.get(run.ownerWorkspaceId) : null;
      // The run's own Workspace decides the provider; Host defaults cover a pre-migration run whose
      // owner was never recorded. The legacy single-project provider is no longer consulted.
      const provider = workspace?.provider ?? workspaceDefaults.provider;
      return runPrompt(paseo!, { cwd, provider, title: "Independent goal review", prompt: `Independently review the current diff against the confirmed goal and acceptance. Read project rules. Do not modify code. Return PASS, FAIL or BLOCKED followed by evidence.` });
    };
    // Delivery clients are built per Workspace so git/gh commands run in the Workspace's own
    // repository. There is no single-project fallback repository any more: an unmapped Goal has no
    // verified repository to reconcile against, and guessing one would push, open, or merge in the
    // wrong repository.
    const gitFor = (repo: string) => new GitDelivery({ cwd: repo });
    const githubFor = (repo: string) => new GitHubDelivery({ command: (argv, options) => runGitHub(argv, repo, options) });
    const pipelineFor = (workspace: WorkspaceConfig) => new WorkflowPipeline({ store: store!, executor, verifier, git: gitFor(workspace.repoPath), github: githubFor(workspace.repoPath), reviewer });
    const deliveriesFor = async (goalId: string): Promise<RecoveryDeliveries> => {
      const goal = await store!.read<GoalRecord>("goals", goalId);
      const ownerId = goal?.workspaceId;
      const workspace = ownerId && workspaceRegistry ? await workspaceRegistry.get(ownerId) : null;
      if (!workspace) throw new DomainError("NOT_FOUND", `No workspace binding for goal ${goalId}`);
      return { git: gitFor(workspace.repoPath), github: githubFor(workspace.repoPath) };
    };
    await recoverState({ store, deliveries: deliveriesFor, now: () => new Date().toISOString() });
    const opportunities = new OpportunityService({ store });
    const analysis = new AnalysisEngine({ analyzeDimension: (input) => analyzeWithAgent(paseo!, input) });
    const headShaFor = (workspace: WorkspaceConfig) => async () => {
      const result = await runCommand(["git", "rev-parse", workspace.baseBranch], { cwd: workspace.repoPath });
      if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr || "Could not read baseline SHA");
      return result.stdout.trim();
    };
    const rsiServiceFor = (workspace: WorkspaceConfig, analysisMode: "git" | "directory") => new ProjectRsiService({
      store: store!, goals: goals!, analysis, opportunities,
      policy: () => workspace.rsiPolicy,
      trustedCommands: hostTrustedCommands,
      headSha: analysisMode === "git" ? headShaFor(workspace) : undefined,
      analysisMode,
    });
    // `reconcileGoal` and `executeOpportunity` read neither a baseline SHA nor the RSI policy —
    // only `scan` does, and scans build a per-Workspace service through `rsiServiceFor` with both.
    // Both dependencies therefore throw rather than supply a value: RSI policy is Workspace-owned
    // (the deprecated Host-level `rsiPolicy` is no longer read), so any value here would be a guess
    // at some other Workspace's policy, and failing loudly beats auto-executing under the wrong one.
    const scanOnly = (name: string) => { throw new DomainError("EFFECT_UNKNOWN", `${name} is only available during scans`); };
    const rsiOps = new ProjectRsiService({
      store: store!, goals: goals!, analysis, opportunities,
      policy: () => scanOnly("RSI policy"),
      trustedCommands: hostTrustedCommands,
      headSha: async () => scanOnly("Baseline SHA"),
    });
    const coordinator = new RsiScanCoordinator({ store });
    const runScan = async (workspace: WorkspaceConfig, trigger: "incremental" | "weekly" | "daily-security" | "manual") => {
      const resolved = await workspaceResolver!.resolve(workspace.workspaceId);
      const analysisMode = resolved.projectKind === "non_git" ? "directory" : "git";
      return coordinator.run(workspace, async () => rsiServiceFor(workspace, analysisMode).scan(workspace, trigger, await goals!.list()));
    };
    const maintenanceRunner = new MaintenanceRunner({ store, memoryStore });
    const maintenanceScheduler = new RsiMaintenanceScheduler({ store, runner: maintenanceRunner, weeklyMaintenanceDay: Number(host.weeklyMaintenanceDay ?? 0), monthlyMaintenanceDay: Number(host.monthlyMaintenanceDay ?? 1) });
    rsiApiServices = {
      store, opportunities, memoryStore,
      // Manual scan-now runs against the selected Workspace's own binding; the legacy
      // single-project adapter is gone. Paused/non-active Workspaces are rejected by the same
      // gate as Goal creation (scans can auto-execute low-risk opportunities).
      scanNow: async (workspaceId, trigger) => runScan(await requireActiveWorkspace(workspaceId), trigger),
      requireActiveWorkspace,
      // Approving an opportunity creates and confirms a Goal, so it passes the same gate as
      // `goal.create` — keyed on the opportunity's own Workspace owner, not the request scope, so
      // an owner-less legacy record can never start work either.
      executeOpportunity: async (opportunity) => {
        const owner = rsiOwnerId(opportunity);
        if (!owner) throw new DomainError("INVALID_INPUT", `Opportunity ${opportunity.id} has no workspace owner`);
        await requireActiveWorkspace(owner);
        return rsiOps.executeOpportunity(opportunity, "paseo-client");
      },
      captureCorrection: async (input) => {
        const workspace = await requireWorkspaceConfig(input.workspaceId);
        return memoryIngestion.captureCorrection({ workspace, text: input.text, goalId: input.goalId });
      },
    };
    registerApisOnce();
    const nightly = new NightlyRunner(store, async ({ dateKey, events }) => ({
      summary: `${dateKey}: ${events.length} audited events; ${events.filter((event) => event.result !== "ok").length} non-success outcomes.`,
      dream: "Review failures and repeated corrections before adding more automation.",
      candidates: [], doneRight: events.filter((event) => event.result === "ok").slice(-5).map((event) => `${event.action}: ${event.goalId ?? "project"}`),
    }));
    const scheduler = new Scheduler({ store, services: {
      run: async (workspaceId, goal) => {
        const workspace = await requireWorkspaceConfig(workspaceId);
        const pipeline = pipelineFor(workspace);
        const result = goal.status === "pr-open" || goal.status === "reviewing" ? await pipeline.resumePr(workspace, goal) : goal.status === "running" ? await pipeline.resumeExisting(workspace, goal) : await pipeline.run(workspace, goal);
        if (result.runId) await memoryIngestion.captureRun({ workspace, goal, runId: result.runId });
        const currentGoal = await store!.read<GoalRecord>("goals", goal.id);
        if (currentGoal) await rsiOps.reconcileGoal(goal.id, currentGoal.status);
        if (result.status === "merged") {
          const merged = await store!.read<GoalRecord>("goals", goal.id);
          if (merged?.mergedAt) await coordinator.onMerged(workspace.workspaceId, merged.mergedAt, workspace.rsiCooldownMinutes);
        }
      },
      scan: async (workspaceId) => {
        const workspace = await requireWorkspaceConfig(workspaceId);
        const instant = new Date().toISOString();
        // Filename keys derived from Workspace IDs are always `workspaceStateKey` digests;
        // raw IDs stay inside record fields for domain identity and exact matching.
        const key = workspaceStateKey(workspace.workspaceId);
        const schedule = (await store!.read<{ lastDeepReviewAt?: string }>("rsi-schedule", key)) ?? {};
        const deepDue = !schedule.lastDeepReviewAt || Date.parse(instant) - Date.parse(schedule.lastDeepReviewAt) >= Number(host.deepReviewIntervalDays ?? 7) * 86_400_000;
        const result = await runScan(workspace, deepDue ? "weekly" : "incremental");
        if (deepDue && result.status === "completed") await store!.write("rsi-schedule", key, { ...schedule, lastDeepReviewAt: instant });
      },
      nightly: async (workspaceId) => {
        const workspace = await requireWorkspaceConfig(workspaceId);
        const now = new Date();
        const key = localDateKey(now.toISOString(), workspace.timezone);
        const time = new Intl.DateTimeFormat("en-GB", { timeZone: workspace.timezone, hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
        if (time >= workspace.nightlyTime) await nightly.run(workspace, key);
      },
      maintenance: async (workspaceId) => {
        const workspace = await requireWorkspaceConfig(workspaceId);
        const instant = new Date().toISOString();
        const key = workspaceStateKey(workspace.workspaceId);
        const schedule = (await store!.read<{ lastSecurityScan?: string }>("rsi-schedule", key)) ?? {};
        const dateKey = localDateKey(instant, workspace.timezone);
        if (host.dailySecurityScan && schedule.lastSecurityScan !== dateKey) {
          const result = await runScan(workspace, "daily-security");
          if (result.status === "completed") await store!.write("rsi-schedule", key, { ...schedule, lastSecurityScan: dateKey });
        }
        await maintenanceScheduler.tick(workspace, instant);
      },
    }, isWorkspaceAvailable: async (workspaceId) => {
      if (!workspaceResolver) return false;
      try {
        return (await workspaceResolver.resolve(workspaceId)).summary.available;
      } catch {
        return false;
      }
    }, isWorkspaceExecutable: async (workspaceId) => {
      if (!workspaceResolver) return false;
      try {
        const resolved = await workspaceResolver.resolve(workspaceId);
        // Non-Git Workspaces still allow read-only analysis, but can never create an execution
        // Worktree. Archived/missing/inaccessible Workspaces are unavailable to both paths.
        return resolved.summary.available && resolved.projectKind === "git";
      } catch {
        return false;
      }
    } });
    await scheduler.start();
    cleanup = () => scheduler.stop();
  }

  server.addHook("agent.turn.before", async (_input, context) => {
    await gated(context);
  });
  const bootGate = createBootGate(boot);
  return async () => { await cleanup(); await settingsUnsubscribe?.(); };
}

import { runCommand } from "./server/security/command";
async function runGitHub(argv: string[], cwd: string, options?: { timeoutMs?: number }) {
  return runCommand(argv, { ...options, cwd });
}
