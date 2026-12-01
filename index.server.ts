import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { GoalRecord, GoalSpec, ProjectConfig } from "./shared/model";
import { ProjectConfigSchema } from "./shared/model";
import { stateSettings } from "./shared/settings";
import { goalSnapshotRpc } from "./shared/snapshot";
import { goalCreateRpc, goalAnswerRpc, goalConfirmRpc, goalActionRpc, goalProposeRpc, goalQuestionnaireRpc, goalQuestionnaireDraftRpc, riskApprovalRpc } from "./shared/rpc";
import { settingsReadRpc, settingsSaveRpc } from "./shared/settings-rpc";
import { readSnapshot } from "./server/snapshot";
import { StateStore, resolveStateDir } from "./server/state/store";
import { migrateLegacyState } from "./server/state/migrations";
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
import { recoverState } from "./server/recovery";
import { readSource } from "./server/intake/source";
import { createBootGate } from "./server/boot-gate";
import { runAgentPrompt } from "./server/execution/wait";
import { DomainError } from "./server/errors";
import { RsiPolicySchema, RsiOpportunitySchema } from "./shared/rsi-model";
import { AnalysisEngine, type AnalyzeDimensionInput, type DimensionAnalysis } from "./server/rsi/analysis";
import { OpportunityService } from "./server/rsi/opportunities";
import { ProjectRsiService } from "./server/rsi/service";
import { MemoryStore } from "./server/memory/store";
import { MaintenanceRunner } from "./server/memory/maintenance";
import { RsiMaintenanceScheduler } from "./server/rsi/scheduler";
import { formatMemoryContext, retrieveMemories } from "./server/memory/retrieval";
import { registerRsiApi } from "./server/rsi-api";
import { createReadOnlySnapshot } from "./server/rsi/workspace";
import { MemoryIngestionService } from "./server/memory/ingestion";

async function runPrompt(paseo: PaseoApi, input: { cwd: string; provider: string; title: string; prompt: string; modeId?: string; signal?: AbortSignal }): Promise<string> {
  const agent = await paseo.agents.create({ cwd: input.cwd, title: input.title, background: true, config: { provider: input.provider, ...(input.modeId ? { modeId: input.modeId } : {}) }, prompt: input.prompt });
  return runAgentPrompt(agent, input.signal);
}

async function analyzeWithAgent(paseo: PaseoApi, input: AnalyzeDimensionInput): Promise<DimensionAnalysis> {
  const snapshot = await createReadOnlySnapshot(input.project.repoPath, input.project.defaultBranch);
  let modeId: string | undefined;
  try {
    const modes = await paseo.providers.listModes(input.project.provider, { cwd: snapshot.cwd });
    modeId = modes.modes?.find((mode) => /read|plan|ask|observe/i.test(`${mode.id} ${mode.label} ${mode.description ?? ""}`))?.id;
  } catch { /* provider mode discovery is optional */ }
  let text: string;
  try {
    text = await runPrompt(paseo, {
      cwd: snapshot.cwd, provider: input.project.provider, title: `RSI ${input.dimension} review`, modeId, signal: input.signal,
      prompt: `Perform a read-only ${input.dimension} review for project ${input.project.id}. Read AGENTS.md, LESSONS.md, goals, runs, evidence, Git history, CI/issues/docs and available metrics. Do not modify files. Return only JSON {summary,opportunities,unavailable}. Each opportunity must include title,summary,evidence:[{kind,ref,summary}],acceptance:[{id,description,kind,command}],paths,risk,confidence,value,urgency,effort,goalAlignment,dependencies. Return [] when evidence is insufficient. Baseline SHA: ${input.headSha ?? "unknown"}. Goals: ${JSON.stringify(input.goals.map((goal) => ({ id: goal.id, title: goal.spec?.title, status: goal.status, revision: goal.revision })))}`,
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
    const fingerprint = createHash("sha256").update(JSON.stringify([input.project.id, input.dimension, String(value.title ?? ""), value.paths ?? []])).digest("hex");
    const candidate = RsiOpportunitySchema.safeParse({
      schemaVersion: 1, id: `opportunity_${randomUUID()}`, projectId: input.project.id, dimension: input.dimension, type,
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
  let cleanup = () => {};
  let store: StateStore | null = null;
  let goals: GoalService | null = null;
  let currentProject: ProjectConfig | null = null;
  let currentRsiPolicy = RsiPolicySchema.parse({});
  let paseo: PaseoApi | null = null;

  const projectFrom = (values: Record<string, unknown>): ProjectConfig => ProjectConfigSchema.parse({
    id: values.projectId, repoPath: values.repoPath, defaultBranch: values.defaultBranch, provider: values.provider,
    verificationProfile: values.verificationProfile, automationMode: values.automationMode, nightlyTime: values.nightlyTime,
    timezone: values.timezone, vetoWindowMinutes: values.vetoWindowMinutes, mergeMethod: values.mergeMethod, rsiCooldownMinutes: values.rsiCooldownMinutes,
  });

  const requireState = (): { store: StateStore; goals: GoalService } => {
    if (!store || !goals) throw new DomainError("STATE_DIR_REQUIRED", "Configure stateDir and repoPath in plugin settings");
    return { store, goals };
  };

  server.handle(goalSnapshotRpc, async (_input, context) => {
    paseo ??= context.paseo;
    bootGate.attach();
    await bootGate.done();
    const state = await settings.read();
    const dir = state.status === "ready" ? resolveStateDir(String(state.values.stateDir)) : resolveStateDir();
    return readSnapshot({ stateDir: dir, globalMemoryDir: state.status === "ready" ? String(state.values.globalMemoryDir ?? "") || undefined : undefined, rsiPolicy: state.status === "ready" ? state.values.rsiPolicy : undefined });
  });

  server.handle(settingsReadRpc, async (_input, context) => {
    bootGate.attach();
    await bootGate.done();
    const state = await settings.read();
    if (state.status !== "ready") throw new DomainError("INVALID_INPUT", state.error);
    const saved = store ? await store.read<ProjectConfig>("projects", String(state.values.projectId)) : null;
    const values = { ...state.values, ...(saved ?? {}) };
    return { revision: createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 16), values };
  });

  server.handle(settingsSaveRpc, async (input) => {
    const state = await settings.read();
    if (state.status !== "ready") throw new DomainError("INVALID_INPUT", state.error);
    const expected = createHash("sha256").update(JSON.stringify({ ...state.values, ...(await store?.read("projects", String(state.values.projectId)) ?? {}) })).digest("hex").slice(0, 16);
    if (input.revision !== expected) throw new DomainError("INVALID_INPUT", "Settings changed elsewhere; reload before saving");
    const project = projectFrom(input.values);
    const root = resolveStateDir(String(input.values.stateDir));
    if (!root) throw new DomainError("STATE_DIR_REQUIRED", "Configure a state directory");
    if (store && root !== store.root) throw new DomainError("INVALID_INPUT", "stateDir changes require a daemon restart and plugin settings command");
    const active = store ?? new StateStore(root);
    if (!store) {
      await migrateLegacyState(root);
      store = active;
      goals = new GoalService({ store });
    }
    await active.write("projects", project.id, { ...project, paused: Boolean(input.values.paused) });
    currentProject = project;
    if (input.values.rsiPolicy) currentRsiPolicy = RsiPolicySchema.parse(input.values.rsiPolicy);
    bootGate.reset();
    bootGate.attach();
    await bootGate.done();
    const values = { ...state.values, ...input.values };
    const revision = createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 16);
    return { revision, values };
  });

  server.handle(goalCreateRpc, async (input) => {
    const { goals: service } = requireState();
    if (input.projectId !== currentProject?.id) throw new DomainError("INVALID_INPUT", "Only the configured single project accepts goals");
    const source = input.source && input.source.kind !== "manual" ? await readSource(input.source, (argv) => runGitHub(argv, currentProject?.repoPath ?? process.cwd()).then((result) => { if (result.exitCode !== 0) throw new Error(result.stderr); return result.stdout; })) : null;
    const goal = await service.create({ ...input, rawInput: source ? `${input.rawInput}\n\nSource: ${source.title}\n${source.url ?? ""}\n${source.text}`.trim() : input.rawInput });
    void clarify(goal);
    return goal;
  });
  server.handle(goalAnswerRpc, async (input) => {
    const { goals: service } = requireState();
    const goal = await service.answerClarification(input.goalId, input.answer);
    await clarify(goal);
    return goal;
  });
  server.handle(goalQuestionnaireRpc, async (input) => {
    const { goals: service } = requireState();
    const goal = await service.get(input.goalId);
    if (!goal.questionnaire) throw new DomainError("INVALID_TRANSITION", "Questionnaire is not ready");
    validateQuestionnaireAnswers(goal.questionnaire, input.answers);
    await service.saveQuestionnaireAnswers(input.goalId, input.answers);
    const claimed = await clarify(goal, input.answers);
    if (!claimed) throw new DomainError("GOAL_CHANGED", "Clarification is already running; reload before submitting again");
    return service.get(input.goalId);
  });
  server.handle(goalQuestionnaireDraftRpc, async (input) => requireState().goals.saveQuestionnaireDraft(input.goalId, input.answers));
  server.handle(goalConfirmRpc, async (input) => requireState().goals.confirm(input.goalId, input.spec, "paseo-client", undefined, { restatement: input.restatement ?? input.spec.title, assumptions: input.assumptions ?? [] }));
  server.handle(goalProposeRpc, async (input) => requireState().goals.propose(input.goalId, input.spec));
  server.handle(goalActionRpc, async (input) => {
    const service = requireState().goals;
    if (input.action === "pause") return service.pause(input.goalId);
    if (input.action === "resume") return service.resume(input.goalId);
    if (input.action === "cancel") return service.cancel(input.goalId);
    if (input.action === "reject") return service.reject(input.goalId);
    return service.requestChanges(input.goalId);
  });
  server.handle(riskApprovalRpc, async (input) => {
    const goal = await requireState().goals.approveRisk(input.goalId, input.decision, input.reason);
    if (goal.status === "clarifying" && goal.questionnaire && goal.questionnaireAnswers.length) await clarify(goal, goal.questionnaireAnswers);
    else if (goal.status === "clarifying") void clarify(goal);
    return goal;
  });

  async function clarify(initial: GoalRecord, answers?: GoalRecord["questionnaireAnswers"]): Promise<boolean> {
    if (!store || !currentProject || currentProject.automationMode === "observe") return false;
    const requestId = randomUUID();
    const phase = answers ? "understanding" as const : "generating" as const;
    const claimed = await store.compareAndSwap<GoalRecord>("goals", initial.id, (current) => current?.status === "clarifying" && current?.clarificationPhase !== "generating" && current?.clarificationPhase !== "understanding", { ...initial, clarificationPhase: phase, clarificationRequestId: requestId });
    if (!claimed) return false;
    try {
      const source = { ...initial, questionnaireAnswers: answers ?? initial.questionnaireAnswers, clarificationPhase: phase, clarificationRequestId: requestId };
      const understanding = Boolean(answers && source.questionnaire);
      const output = await runPrompt(paseo!, { cwd: currentProject.repoPath, provider: currentProject.provider, title: `Clarify ${initial.id}`, prompt: understanding ? buildUnderstandingPrompt(source, source.questionnaire!) : buildClarificationPrompt(source, currentProject.repoPath) });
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
    const root = resolveStateDir(String(state.values.stateDir)) || store?.root || "";
    const repoPath = String(state.values.repoPath || currentProject?.repoPath || "");
    if (!root || !repoPath.trim()) return;
    await migrateLegacyState(root);
    store = new StateStore(root);
    goals = new GoalService({ store });
    const configured = projectFrom({ ...state.values, repoPath, ...(currentProject ?? {}) });
    currentProject = (await store.read<ProjectConfig>("projects", configured.id)) ?? configured;
    await store.write("projects", currentProject.id, { ...currentProject, paused: (await store.read<{ paused?: boolean }>("projects", currentProject.id))?.paused ?? state.values.paused });
    currentRsiPolicy = RsiPolicySchema.parse(state.values.rsiPolicy ?? {});
    const globalMemoryDir = String(state.values.globalMemoryDir ?? "");
    const memoryStore = new MemoryStore({ projectStore: store, globalStore: globalMemoryDir ? new StateStore(globalMemoryDir) : undefined });
    const memoryIngestion = new MemoryIngestionService({ store, memoryStore });
    const executor = new PaseoExecutor({ paseo: paseo!, memoryContext: async () => {
      const memories = await retrieveMemories({ store: memoryStore, projectId: currentProject!.id, globalMemoryMode: state.values.globalMemoryMode });
      return formatMemoryContext(memories);
    }, isStopped: async (goalId) => {
      const goal = await store!.read<GoalRecord>("goals", goalId);
      return !goal || ["paused", "canceled", "rejected"].includes(goal.status);
    }, notifier: async (notice) => {
      await store!.appendEvent({ schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "goal-agent", action: "agent.notification", goalId: notice.goalId, result: "sent", details: { title: notice.title, body: notice.body } });
    } });
    const git = new GitDelivery({ cwd: currentProject.repoPath });
    const github = new GitHubDelivery({ command: (argv, options) => runGitHub(argv, currentProject!.repoPath, options) });
    const verifier = new Verifier({ isCommandAllowed: (argv) => (state.values.trustedVerificationCommands ?? []).some((allowed) => JSON.stringify(allowed) === JSON.stringify(argv)) });
    const reviewer = async ({ cwd }: { cwd: string }) => runPrompt(paseo!, { cwd, provider: currentProject!.provider, title: "Independent goal review", prompt: `Independently review the current diff against the confirmed goal and acceptance. Read project rules. Do not modify code. Return PASS, FAIL or BLOCKED followed by evidence.` });
    const pipeline = new WorkflowPipeline({ store, executor, verifier, git, github, reviewer });
    await recoverState({ store, git, github, now: () => new Date().toISOString() });
    const opportunities = new OpportunityService({ store });
    const analysis = new AnalysisEngine({ analyzeDimension: (input) => analyzeWithAgent(paseo!, input) });
    const projectRsi = new ProjectRsiService({
      store, goals, analysis, opportunities, policy: () => currentRsiPolicy, trustedCommands: state.values.trustedVerificationCommands ?? [],
      headSha: async () => {
        const result = await runCommand(["git", "rev-parse", currentProject!.defaultBranch], { cwd: currentProject!.repoPath });
        if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr || "Could not read baseline SHA");
        return result.stdout.trim();
      },
    });
    const coordinator = new RsiScanCoordinator({ store });
    const runScan = (project: ProjectConfig, trigger: "incremental" | "weekly" | "daily-security" | "manual") => coordinator.run(project, async () => projectRsi.scan(project, trigger, await goals!.list()));
    const maintenanceRunner = new MaintenanceRunner({ store, memoryStore });
    const maintenanceScheduler = new RsiMaintenanceScheduler({ store, runner: maintenanceRunner, weeklyMaintenanceDay: Number(state.values.weeklyMaintenanceDay ?? 0), monthlyMaintenanceDay: Number(state.values.monthlyMaintenanceDay ?? 1) });
    registerRsiApi(server, { store, opportunities, memoryStore, scanNow: async (trigger) => runScan(currentProject!, trigger), executeOpportunity: (opportunity) => projectRsi.executeOpportunity(opportunity, "paseo-client"), captureCorrection: (input) => memoryIngestion.captureCorrection({ project: currentProject!, text: input.text, goalId: input.goalId }) });
    const nightly = new NightlyRunner(store, async ({ project, dateKey, events }) => ({
      summary: `${dateKey}: ${events.length} audited events; ${events.filter((event) => event.result !== "ok").length} non-success outcomes.`,
      dream: "Review failures and repeated corrections before adding more automation.",
      candidates: [], doneRight: events.filter((event) => event.result === "ok").slice(-5).map((event) => `${event.action}: ${event.goalId ?? "project"}`),
    }));
    const scheduler = new Scheduler({ store, services: {
      run: async (projectId, goal) => {
        const project = (await store!.read<ProjectConfig>("projects", projectId))!;
        if (projectId === currentProject!.id) {
          const result = goal.status === "pr-open" || goal.status === "reviewing" ? await pipeline.resumePr(project, goal) : goal.status === "running" ? await pipeline.resumeExisting(project, goal) : await pipeline.run(project, goal);
          if (result.runId) await memoryIngestion.captureRun({ project, goal, runId: result.runId });
          const currentGoal = await store!.read<GoalRecord>("goals", goal.id);
          if (currentGoal) await projectRsi.reconcileGoal(goal.id, currentGoal.status);
          if (result.status === "merged") {
            const merged = await store!.read<GoalRecord>("goals", goal.id);
            if (merged?.mergedAt) await coordinator.onMerged(project.id, merged.mergedAt, project.rsiCooldownMinutes);
          }
        }
      },
      scan: async (projectId) => {
        const project = await awaitStoreProject(projectId);
        const instant = new Date().toISOString();
        const schedule = (await store!.read<{ lastDeepReviewAt?: string }>("rsi-schedule", project.id)) ?? {};
        const deepDue = !schedule.lastDeepReviewAt || Date.parse(instant) - Date.parse(schedule.lastDeepReviewAt) >= Number(state.values.deepReviewIntervalDays ?? 7) * 86_400_000;
        const result = await runScan(project, deepDue ? "weekly" : "incremental");
        if (deepDue && result.status === "completed") await store!.write("rsi-schedule", project.id, { ...schedule, lastDeepReviewAt: instant });
      },
      nightly: async (projectId) => {
        const project = await awaitStoreProject(projectId);
        const now = new Date();
        const key = localDateKey(now.toISOString(), project.timezone);
        const time = new Intl.DateTimeFormat("en-GB", { timeZone: project.timezone, hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
        if (time >= project.nightlyTime) await nightly.run(project, key);
      },
      maintenance: async (projectId) => {
        const project = await awaitStoreProject(projectId);
        const instant = new Date().toISOString();
        const schedule = (await store!.read<{ lastSecurityScan?: string }>("rsi-schedule", project.id)) ?? {};
        const key = localDateKey(instant, project.timezone);
        if (state.values.dailySecurityScan && schedule.lastSecurityScan !== key) {
          const result = await runScan(project, "daily-security");
          if (result.status === "completed") await store!.write("rsi-schedule", project.id, { ...schedule, lastSecurityScan: key });
        }
        await maintenanceScheduler.tick(project, instant);
      },
    } });
    async function awaitStoreProject(projectId: string): Promise<ProjectConfig> {
      return (await store!.read<ProjectConfig>("projects", projectId)) ?? { ...currentProject!, id: projectId };
    }
    await scheduler.start();
    cleanup = () => { void scheduler.stop(); };
  }

  server.addHook("agent.turn.before", async (_input, context) => {
    paseo ??= context.paseo;
    bootGate.attach();
    await bootGate.done();
  });
  const bootGate = createBootGate(boot);
  return () => cleanup();
}

import { runCommand } from "./server/security/command";
async function runGitHub(argv: string[], cwd: string, options?: { timeoutMs?: number }) {
  return runCommand(argv, { ...options, cwd });
}
