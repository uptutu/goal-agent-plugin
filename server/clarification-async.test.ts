import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { GoalRecordSchema, type GoalRecord, type GoalSpec } from "../shared/model";
import { agentLanguageSyncRpc } from "../shared/agent-language";
import { goalCreateRpc } from "../shared/rpc";
import { settingsReadRpc, settingsSaveRpc } from "../shared/settings-rpc";
import { StateStore } from "./state/store";
import type { PaseoApi } from "./paseo-types";

type Hook = (input: unknown, context: { paseo: PaseoApi }) => Promise<void>;
type Handler = (input: never, context: { paseo: PaseoApi }) => Promise<unknown>;

const scope = "project:v1:proj_1";
const TIMED_OUT = Symbol("timed out");

const spec: GoalSpec = {
  title: "Export the ledger as CSV",
  problem: "There is no export",
  desiredOutcome: "A CSV export of the ledger",
  nonGoals: [], users: [], constraints: [],
  acceptanceCriteria: [{ id: "ac1", description: "the export is tested", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
  allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
};

const questionnaire = {
  schemaVersion: 1 as const,
  questions: [{
    id: "q1", title: "Which scope?", firstPrinciples: "Scope changes the work", decisionImpact: "Changes paths",
    kind: "single" as const,
    options: [
      { id: "small", label: "Small", benefits: "Fast", costs: "Limited", risks: "Misses cases" },
      { id: "wide", label: "Wide", benefits: "Complete", costs: "Slow", risks: "More review" },
    ],
    recommendedOptionId: "small", recommendationReason: "Start small", reversibility: "easy" as const, required: true,
  }],
};

function harness(values: Record<string, unknown>) {
  const handled = new Map<string, Handler>();
  const hooks: Hook[] = [];
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values }) }),
    handle: (rpc: { name: string }, handler: Handler) => { handled.set(rpc.name, handler); },
    addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
  } as unknown as PluginServerContext;
  return { handled, hooks, server };
}

/**
 * A Paseo host whose clarification agent never answers until the test says so. The agent promise
 * models a real model round trip: it lasts far longer than the host's 30 second plugin RPC budget.
 */
function deferredPaseo(
  root: string,
  scriptedResponses?: unknown[],
  settings: { providerCatalog?: Array<{ entries: unknown[] }>; agentProfiles?: unknown[] } = {},
) {
  let settle: ((result: unknown) => void) | null = null;
  const finished = new Promise((resolve) => { settle = resolve; });
  const prompts: Array<{ config: unknown; prompt: string }> = [];
  const createAgent = vi.fn(async (input: { config: unknown; prompt: string }) => {
    prompts.push({ config: input.config, prompt: input.prompt });
    const result = scriptedResponses?.shift();
    return {
      id: `agent_${prompts.length}`,
      waitForFinish: async () => result ?? finished,
      archive: async () => undefined,
      refresh: async () => ({ agent: { status: "running" } }),
      lastUsage: null,
    };
  });
  const waitForReady = vi.fn(async () => settings.providerCatalog?.shift() ?? ({
    entries: [{ provider: "custom", label: "Custom", status: "ready", enabled: true, models: [{ id: "model/4", label: "Model 4" }] }],
  }));
  const workspace = { id: "wks_fresh", title: "Alpha", name: "alpha", projectId: "proj_1", projectDisplayName: "Alpha project", workspaceDirectory: root, projectRootPath: root, projectKind: "git", gitRuntime: { currentBranch: "main" }, background: false };
  const project = { projectId: "proj_1", projectKey: "alpha", projectDisplayName: "Alpha project", projectCustomName: null, projectCustomIconRevision: null, projectIconRevision: null, projectRootPath: root, projectKind: "git" };
  return {
    settle: (result: unknown) => settle?.(result),
    createAgent,
    prompts,
    waitForReady,
    api: {
      workspaces: {
        list: async () => ({ entries: [workspace], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({ refresh: async () => ({ ...workspace, id }) }),
      },
      projects: { list: async () => ({ projects: [project] }) },
      providers: { snapshot: vi.fn(async () => ({ entries: [] })), waitForReady },
      config: { get: async () => ({ config: { agentProfiles: settings.agentProfiles ?? [] } }) },
      agents: { create: createAgent },
    } as unknown as PaseoApi,
  };
}

async function boot(root: string, values: Record<string, unknown>, paseo: PaseoApi) {
  const { handled, hooks, server } = harness(values);
  const dispose = contribute(server);
  await hooks[0]({}, { paseo });
  const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
  await select({ workspaceId: scope });
  return { handled, dispose };
}

async function withDeadline<T>(work: Promise<T>, ms = 2000): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitUntil(check: () => Promise<boolean>, message: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Counts the reads and the compare-and-swap writes the plugin makes to one Goal, so a test can
 * tell "the late answer was processed and refused" from "the late answer was never seen".
 */
function trackGoalAccess(goalId: string) {
  const originalRead = StateStore.prototype.read;
  const originalSwap = StateStore.prototype.compareAndSwap;
  let reads = 0;
  let writes = 0;
  let baseline = 0;
  const readSpy = vi.spyOn(StateStore.prototype, "read").mockImplementation((async function (this: StateStore, collection: string, id: string) {
    const result = await originalRead.call(this, collection, id);
    if (collection === "goals" && id === goalId) reads += 1;
    return result;
  }) as never);
  const writeSpy = vi.spyOn(StateStore.prototype, "compareAndSwap").mockImplementation((async function (this: StateStore, collection: string, id: string, matches: (current: unknown) => boolean, value: unknown) {
    const result = await originalSwap.call(this, collection, id, matches as never, value as never);
    if (collection === "goals" && id === goalId) writes += 1;
    return result;
  }) as never);
  return {
    reads: () => reads,
    writes: () => writes,
    /**
     * Starts a new measurement window. The reads that follow are the ones the test causes, not
     * the ones the boot and the setup already made.
     */
    arm: () => { baseline = reads; },
    readsSinceArm: () => reads - baseline,
    restore: () => { readSpy.mockRestore(); writeSpy.mockRestore(); },
  };
}

/** Captures the plugin's error log while a test runs. */
function captureConsoleError() {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  return { lines, restore: () => spy.mockRestore() };
}

const values = (root: string) => ({
  stateDir: root, defaultBranch: "main",
  workspaceDefaults: { provider: "custom/model/4", automationMode: "propose" },
});

describe("clarification runs in the background", () => {
  it("sends the synced language to new Agents and remembers it across restarts and overrides", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-agent-language-"));
    const hostValues = values(root);
    const observed = { status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["Which scope?"] }) };
    const paseo = deferredPaseo(root, [observed, observed, observed, observed]);
    const context = { paseo: paseo.api };
    let plugin = await boot(root, hostValues, paseo.api);
    const promptForNewGoal = async (index: number) => {
      const create = plugin.handled.get(goalCreateRpc.name)!;
      const goal = await create({ workspaceId: scope, rawInput: "Ship the export" } as never, context) as GoalRecord;
      const store = new StateStore(root);
      await waitUntil(async () => (await store.read<GoalRecord>("goals", goal.id))?.clarificationPhase === "answering", "the language test goal did not finish clarifying");
      return paseo.prompts[index].prompt;
    };
    const saveLanguage = async (agentLanguage: "auto" | "en") => {
      const read = plugin.handled.get(settingsReadRpc.name)!;
      const save = plugin.handled.get(settingsSaveRpc.name)!;
      const current = await read({} as never, context) as { revision: string };
      const input = settingsSaveRpc.input.parse({
        revision: current.revision,
        values: { ...hostValues, agentLanguage },
      });
      await save(input as never, context);
    };
    try {
      const sync = plugin.handled.get(agentLanguageSyncRpc.name)!;
      await sync({ locale: "zh-CN" } as never, context);
      expect(await promptForNewGoal(0)).toContain("请一律使用简体中文");

      await plugin.dispose();
      plugin = await boot(root, hostValues, paseo.api);
      expect(await promptForNewGoal(1)).toContain("请一律使用简体中文");

      await saveLanguage("en");
      await plugin.handled.get(agentLanguageSyncRpc.name)!({ locale: "zh-TW" } as never, context);
      expect(await promptForNewGoal(2)).toContain("Use English");

      await saveLanguage("auto");
      expect(await promptForNewGoal(3)).toContain("請一律使用繁體中文");
    } finally {
      await plugin.dispose();
    }
  });

  it("uses the latest app language after the schema correction launch check", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-correction-language-"));
    const proposal = { kind: "proposal", restatement: "导出账本", spec, assumptions: [] };
    const paseo = deferredPaseo(root, [undefined, { status: "idle", lastMessage: JSON.stringify(proposal) }]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    const context = { paseo: paseo.api };
    let releaseLookup!: () => void;
    const lookupRelease = new Promise<void>(resolve => { releaseLookup = resolve; });
    try {
      const sync = handled.get(agentLanguageSyncRpc.name)!;
      await sync({ locale: "en" } as never, context);
      const goal = await handled.get(goalCreateRpc.name)!({ workspaceId: scope, rawInput: "Export the ledger" } as never, context) as GoalRecord;
      await waitUntil(async () => paseo.prompts.length === 1, "the original prompt was not sent");
      expect(paseo.prompts[0].prompt).toContain("Use English (en)");

      let checkingProject = false;
      const listProjects = paseo.api.projects.list.bind(paseo.api.projects);
      vi.spyOn(paseo.api.projects, "list").mockImplementationOnce(async (...args) => {
        checkingProject = true;
        await lookupRelease;
        return listProjects(...args);
      });
      paseo.settle({ status: "idle", lastMessage: JSON.stringify({ ...proposal, spec: { ...spec, title: "" } }) });
      await waitUntil(async () => checkingProject, "the correction launch check did not start");
      await sync({ locale: "zh-CN" } as never, context);
      releaseLookup();
      const store = new StateStore(root);
      await waitUntil(async () => (await store.read<GoalRecord>("goals", goal.id))?.clarificationPhase === "ready", "the corrected proposal was not saved");
      expect(paseo.prompts[1].prompt).toContain("请一律使用简体中文");
      expect(paseo.prompts[1].prompt).toContain("did not match the required proposal schema");
      expect(paseo.prompts[1].prompt).not.toContain("Use English (en)");
    } finally {
      releaseLookup();
      await dispose();
    }
  });

  it("returns the claimed goal while the model is still answering", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-claim-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_claim_async", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_claim_async", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      const result = await withDeadline(answer({ workspaceId: scope, goalId: "goal_claim_async", answer: "use the wide scope" }));
      expect(result).not.toBe(TIMED_OUT);
      const claimed = result as GoalRecord;
      expect(claimed.clarificationPhase).toBe("generating");
      expect(claimed.clarificationAnswers).toEqual(["use the wide scope"]);
      await waitUntil(async () => paseo.createAgent.mock.calls.length === 1, "the claimed clarification agent did not launch");
      expect(paseo.createAgent).toHaveBeenCalledTimes(1);
    } finally {
      paseo.settle({ status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["Which scope?"] }) });
      await dispose();
    }
  });

  it("starts one agent for two concurrent submissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-concurrent-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_concurrent", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_concurrent", workspaceId: scope, status: "clarifying",
        rawInput: "Clarify", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "answering",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      const settled = await withDeadline(Promise.allSettled([
        answer({ workspaceId: scope, goalId: "goal_concurrent", answer: "first" }),
        answer({ workspaceId: scope, goalId: "goal_concurrent", answer: "second" }),
      ]));
      expect(settled).not.toBe(TIMED_OUT);
      await waitUntil(async () => paseo.createAgent.mock.calls.length === 1, "the concurrent clarification agent did not launch");
      expect(paseo.createAgent).toHaveBeenCalledTimes(1);
      const stored = await store.read<GoalRecord>("goals", "goal_concurrent");
      expect([...(stored?.clarificationAnswers ?? [])].sort()).toEqual(["first", "second"]);
      expect(stored?.revision).toBe(3);
    } finally {
      paseo.settle({ status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["Which scope?"] }) });
      await dispose();
    }
  });

  it("commits the proposal after the model answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-proposal-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_proposal", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_proposal", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z",
        clarificationPhase: "answering", questionnaire,
      }));
      const submit = handled.get("goal-agent.goal.questionnaire") as (input: { workspaceId: string; goalId: string; answers: unknown[] }) => Promise<GoalRecord>;
      const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "", skipped: false }];
      const result = await withDeadline(submit({ workspaceId: scope, goalId: "goal_proposal", answers }));
      expect(result).not.toBe(TIMED_OUT);
      expect((result as GoalRecord).clarificationPhase).toBe("understanding");

      paseo.settle({
        status: "idle",
        lastMessage: JSON.stringify({ kind: "proposal", summary: "导出 CSV 账本", restatement: "Ship the export", spec, assumptions: [] }),
      });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_proposal"))?.clarificationPhase === "ready", "the proposal was not committed");
      const stored = await store.read<GoalRecord>("goals", "goal_proposal");
      expect(stored).toMatchObject({ status: "awaiting-confirmation", clarificationPhase: "ready", summary: "导出 CSV 账本" });
      expect(stored?.pendingSpec?.title).toBe(spec.title);
    } finally {
      paseo.settle({ status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["Which scope?"] }) });
      await dispose();
    }
  });

  it("commits a direct proposal with its summary", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-direct-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_direct", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_direct", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      const result = await withDeadline(answer({ workspaceId: scope, goalId: "goal_direct", answer: "the standard format" }));
      expect(result).not.toBe(TIMED_OUT);

      paseo.settle({
        status: "idle",
        lastMessage: JSON.stringify({ kind: "proposal", summary: "导出 CSV 账本", restatement: "Ship the export", spec, assumptions: [] }),
      });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_direct"))?.clarificationPhase === "ready", "the direct proposal was not committed");
      const stored = await store.read<GoalRecord>("goals", "goal_direct");
      expect(stored).toMatchObject({ status: "awaiting-confirmation", clarificationPhase: "ready", summary: "导出 CSV 账本" });
    } finally {
      paseo.settle({ status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["Which scope?"] }) });
      await dispose();
    }
  });

  it("corrects one invalid proposal with the selected provider", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-clarification-correction-"));
    const invalid = {
      status: "idle",
      lastMessage: JSON.stringify({
        kind: "proposal", restatement: "Ship the export", assumptions: [],
        spec: { acceptanceCriteria: [{ id: "ac1", criterion: "CSV export works" }] },
      }),
    };
    const valid = { status: "idle", lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", spec, assumptions: [] }) };
    const paseo = deferredPaseo(root, [invalid, valid]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_corrected", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_corrected", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      await answer({ workspaceId: scope, goalId: "goal_corrected", answer: "the standard format" });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_corrected"))?.clarificationPhase === "ready", "the corrected proposal was not committed");

      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      expect(paseo.prompts[1]?.prompt).toContain("spec.title");
      expect(paseo.prompts[1]?.prompt).toContain("spec.acceptanceCriteria[0].description");
      expect(paseo.prompts[1]?.prompt).not.toContain("CSV export works");
      expect(paseo.prompts[1]?.config).toMatchObject({ provider: "custom/model/4" });
      expect((await store.read<GoalRecord>("goals", "goal_corrected"))?.pendingSpec?.acceptanceCriteria).toHaveLength(1);
    } finally {
      await dispose();
    }
  });

  it("corrects empty restatement and assumption entries without echoing them", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-correction-proposal-fields-"));
    const invalid = {
      status: "idle",
      lastMessage: JSON.stringify({ kind: "proposal", restatement: "  ", spec, assumptions: ["  "] }),
    };
    const valid = { status: "idle", lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", spec, assumptions: [] }) };
    const paseo = deferredPaseo(root, [invalid, valid]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_correction_fields", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_correction_fields", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      await answer({ workspaceId: scope, goalId: "goal_correction_fields", answer: "the standard format" });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_correction_fields"))?.clarificationPhase === "ready", "the corrected response fields were not committed");

      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      expect(paseo.prompts[1]?.prompt).toContain("proposal.restatement: missing or empty value");
      expect(paseo.prompts[1]?.prompt).toContain("proposal.assumptions[0]: missing or empty value");
      expect(paseo.prompts[1]?.prompt).not.toContain('"assumptions":["  "]');
    } finally {
      await dispose();
    }
  });

  it("blocks after one repeated invalid proposal without inventing acceptance gates", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-clarification-correction-fails-"));
    const invalid = {
      status: "idle",
      lastMessage: JSON.stringify({
        kind: "proposal", restatement: "Ship the export", assumptions: [],
        spec: { acceptanceCriteria: [{ id: "ac1", criterion: "CSV export works" }] },
      }),
    };
    const paseo = deferredPaseo(root, [invalid, invalid]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_correction_fails", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_correction_fails", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      await answer({ workspaceId: scope, goalId: "goal_correction_fails", answer: "the standard format" });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_correction_fails"))?.clarificationPhase === "blocked", "the repeated invalid proposal was not blocked");

      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      const stored = await store.read<GoalRecord>("goals", "goal_correction_fails");
      expect(stored?.blockedReason).toContain("spec.title");
      expect(stored?.blockedReason).toContain("spec.acceptanceCriteria[0].description");
      expect(stored?.blockedReason).not.toContain("CSV export works");
      expect(stored?.pendingSpec).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it("retries malformed JSON once during understanding and commits only a proposal", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-understanding-json-correction-"));
    const malformed = { status: "idle", lastMessage: "not JSON; malformed model output" };
    const valid = { status: "idle", lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", spec, assumptions: [] }) };
    const paseo = deferredPaseo(root, [malformed, valid]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_json_corrected", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_json_corrected", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z",
        clarificationPhase: "answering", questionnaire,
      }));
      const submit = handled.get("goal-agent.goal.questionnaire") as (input: { workspaceId: string; goalId: string; answers: unknown[] }) => Promise<GoalRecord>;
      const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "", skipped: false }];
      await submit({ workspaceId: scope, goalId: "goal_json_corrected", answers });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_json_corrected"))?.clarificationPhase === "ready", "the corrected understanding was not committed");

      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      expect(paseo.prompts[1]?.prompt).toContain("Expected a structured JSON response");
      expect(paseo.prompts[1]?.prompt).not.toContain("malformed model output");
      expect((await store.read<GoalRecord>("goals", "goal_json_corrected"))?.questionnaireAnswers).toEqual(answers);
    } finally {
      await dispose();
    }
  });

  it("stays blocked after malformed JSON on both understanding attempts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-understanding-json-correction-fails-"));
    const malformed = { status: "idle", lastMessage: "still not JSON" };
    const paseo = deferredPaseo(root, [malformed, malformed]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_json_correction_fails", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_json_correction_fails", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z",
        clarificationPhase: "answering", questionnaire,
      }));
      const submit = handled.get("goal-agent.goal.questionnaire") as (input: { workspaceId: string; goalId: string; answers: unknown[] }) => Promise<GoalRecord>;
      const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "", skipped: false }];
      await submit({ workspaceId: scope, goalId: "goal_json_correction_fails", answers });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_json_correction_fails"))?.clarificationPhase === "blocked", "the repeated malformed response was not blocked");

      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      const stored = await store.read<GoalRecord>("goals", "goal_json_correction_fails");
      expect(stored?.blockedReason).toContain("structured JSON");
      expect(stored?.questionnaireAnswers).toEqual(answers);
    } finally {
      await dispose();
    }
  });

  it("does not launch a schema correction after cancellation or project pause", async () => {
    for (const state of ["canceled", "paused"] as const) {
      const root = await mkdtemp(join(tmpdir(), `goal-correction-${state}-`));
      const paseo = deferredPaseo(root);
      const { handled, dispose } = await boot(root, values(root), paseo.api);
      try {
        const store = new StateStore(root);
        const goalId = `goal_correction_${state}`;
        await store.write("goals", goalId, GoalRecordSchema.parse({
          schemaVersion: 2, id: goalId, workspaceId: scope, status: "clarifying",
          rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
        }));
        const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
        await answer({ workspaceId: scope, goalId, answer: "the standard format" });
        await waitUntil(async () => paseo.createAgent.mock.calls.length === 1, "the first clarification agent did not start");

        if (state === "canceled") {
          const current = await store.read<GoalRecord>("goals", goalId);
          await store.write("goals", goalId, GoalRecordSchema.parse({ ...current, status: "canceled" }));
        } else {
          const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
          const selected = await select({ workspaceId: scope });
          const save = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
          await save({ workspaceId: scope, revision: selected.revision, values: { paused: true } });
        }

        paseo.settle({
          status: "idle",
          lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", spec: { acceptanceCriteria: [] }, assumptions: [] }),
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(paseo.createAgent, state).toHaveBeenCalledTimes(1);
        const stored = await store.read<GoalRecord>("goals", goalId);
        if (state === "canceled") expect(stored?.status).toBe("canceled");
        else expect(stored).toMatchObject({ status: "blocked", clarificationPhase: "blocked" });
      } finally {
        await dispose();
      }
    }
  });

  it("does not let a correction replace understanding answers with new questions", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-understanding-no-new-questions-"));
    const invalid = {
      status: "idle",
      lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", assumptions: [], spec: {} }),
    };
    const questions = { status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["What format?"] }) };
    const paseo = deferredPaseo(root, [invalid, questions]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_no_new_questions", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_no_new_questions", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z",
        clarificationPhase: "answering", questionnaire,
      }));
      const submit = handled.get("goal-agent.goal.questionnaire") as (input: { workspaceId: string; goalId: string; answers: unknown[] }) => Promise<GoalRecord>;
      const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "", skipped: false }];
      await submit({ workspaceId: scope, goalId: "goal_no_new_questions", answers });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_no_new_questions"))?.clarificationPhase === "blocked", "the non-proposal correction was not blocked");
      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      const stored = await store.read<GoalRecord>("goals", "goal_no_new_questions");
      expect(stored?.blockedReason).toContain("must return a proposal");
      expect(stored?.questionnaireAnswers).toEqual(answers);
    } finally {
      await dispose();
    }
  });

  it.each(["questions", "questionnaire"] as const)("requires a proposal on the original understanding response (%s)", async (kind) => {
    const root = await mkdtemp(join(tmpdir(), `goal-understanding-original-${kind}-`));
    const original = kind === "questions"
      ? { kind, questions: ["What format?"] }
      : { kind, questionnaire };
    const paseo = deferredPaseo(root, [{ status: "idle", lastMessage: JSON.stringify(original) }]);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", `goal_original_${kind}`, GoalRecordSchema.parse({
        schemaVersion: 2, id: `goal_original_${kind}`, workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z",
        clarificationPhase: "answering", questionnaire,
      }));
      const submit = handled.get("goal-agent.goal.questionnaire") as (input: { workspaceId: string; goalId: string; answers: unknown[] }) => Promise<GoalRecord>;
      const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "", skipped: false }];
      await submit({ workspaceId: scope, goalId: `goal_original_${kind}`, answers });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", `goal_original_${kind}`))?.clarificationPhase === "blocked", "non-proposal understanding response was not blocked");

      expect(paseo.createAgent).toHaveBeenCalledTimes(1);
      const stored = await store.read<GoalRecord>("goals", `goal_original_${kind}`);
      expect(stored?.blockedReason).toContain("Understanding must return a proposal");
      expect(stored?.questionnaireAnswers).toEqual(answers);
    } finally {
      await dispose();
    }
  });

  it("pins automatic provider and mode across proposal correction", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-correction-pinned-launch-"));
    const invalid = {
      status: "idle",
      lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", assumptions: [], spec: {} }),
    };
    const valid = { status: "idle", lastMessage: JSON.stringify({ kind: "proposal", restatement: "Ship the export", spec, assumptions: [] }) };
    const paseo = deferredPaseo(root, [invalid, valid], {
      providerCatalog: [
        { entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "model/4", label: "Model 4" }] }] },
        { entries: [{ provider: "other", status: "ready", enabled: true, models: [{ id: "model/9", label: "Model 9" }] }] },
      ],
      agentProfiles: [{ provider: "custom", model: "model/4", modeId: "review-mode" }],
    });
    const autoValues = { ...values(root), workspaceDefaults: { provider: "automatic", automationMode: "propose" } };
    const { handled, dispose } = await boot(root, autoValues, paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_pinned_launch", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_pinned_launch", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      await answer({ workspaceId: scope, goalId: "goal_pinned_launch", answer: "the standard format" });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_pinned_launch"))?.clarificationPhase === "ready", "the corrected automatic proposal was not committed");

      expect(paseo.waitForReady).toHaveBeenCalledTimes(1);
      expect(paseo.createAgent).toHaveBeenCalledTimes(2);
      expect(paseo.prompts[0]?.config).toEqual({ provider: "custom/model/4", modeId: "review-mode" });
      expect(paseo.prompts[1]?.config).toEqual(paseo.prompts[0]?.config);
    } finally {
      await dispose();
    }
  });

  it("rechecks project policy after provider lookup and before the first agent launch", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-policy-during-provider-lookup-"));
    const paseo = deferredPaseo(root);
    let releaseCatalog!: () => void;
    let markLookupStarted!: () => void;
    const catalogRelease = new Promise<void>((resolve) => { releaseCatalog = resolve; });
    const lookupStarted = new Promise<void>((resolve) => { markLookupStarted = resolve; });
    paseo.waitForReady.mockImplementation(async () => {
      markLookupStarted();
      await catalogRelease;
      return { entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "model/4", label: "Model 4" }] }] };
    });
    const autoValues = { ...values(root), workspaceDefaults: { provider: "automatic", automationMode: "propose" } };
    const { handled, dispose } = await boot(root, autoValues, paseo.api);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_policy_during_lookup", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_policy_during_lookup", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      await answer({ workspaceId: scope, goalId: "goal_policy_during_lookup", answer: "the standard format" });
      await lookupStarted;

      const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
      const selected = await select({ workspaceId: scope });
      const save = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
      await save({ workspaceId: scope, revision: selected.revision, values: { paused: true } });
      releaseCatalog();
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_policy_during_lookup"))?.clarificationPhase === "blocked", "the policy change did not stop clarification");

      expect(paseo.createAgent).not.toHaveBeenCalled();
      expect((await store.read<GoalRecord>("goals", "goal_policy_during_lookup"))?.blockedReason).toContain("active policy changed");
    } finally {
      releaseCatalog();
      await dispose();
    }
  });

  it("blocks the goal when the background run fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-failure-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    const captured = captureConsoleError();
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_failure", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_failure", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      const result = await withDeadline(answer({ workspaceId: scope, goalId: "goal_failure", answer: "any answer" }));
      expect(result).not.toBe(TIMED_OUT);

      paseo.settle({ status: "idle", lastMessage: "this is not a structured answer" });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_failure"))?.clarificationPhase === "blocked", "the failure was not recorded");
      const stored = await store.read<GoalRecord>("goals", "goal_failure");
      expect(stored?.status).toBe("blocked");
      expect(stored?.blockedReason).toBeTruthy();
      // A domain failure keeps its own message: it says what to fix and is written by the plugin.
      expect(stored?.blockedReason).toContain("structured JSON");
      const line = captured.lines.find((entry) => entry.includes("goal_failure"));
      expect(line).toBeTruthy();
      expect(line).toContain("INVALID_SPEC");
      expect(line).toContain("goal_failure");
      expect(paseo.createAgent).toHaveBeenCalledTimes(1);
    } finally {
      captured.restore();
      await dispose();
    }
  });

  it("keeps a provider failure out of the Goal record and out of the log", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-provider-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    const captured = captureConsoleError();
    const secret = "sk-live-1234567890";
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_provider", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_provider", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      const result = await withDeadline(answer({ workspaceId: scope, goalId: "goal_provider", answer: "any answer" }));
      expect(result).not.toBe(TIMED_OUT);

      // The provider fails and its error carries a credential.
      paseo.settle({ status: "failed", error: `Authorization: Bearer ${secret}` });
      await waitUntil(async () => (await store.read<GoalRecord>("goals", "goal_provider"))?.clarificationPhase === "blocked", "the provider failure was not recorded");
      const stored = await store.read<GoalRecord>("goals", "goal_provider");
      expect(stored?.status).toBe("blocked");
      expect(stored?.blockedReason).toBeTruthy();
      // The Goal record keeps a safe, actionable reason and nothing of the provider's text.
      expect(stored?.blockedReason).not.toContain(secret);
      expect(stored?.blockedReason).not.toContain("Bearer");
      expect(stored?.blockedReason).toContain("Retry");
      const line = captured.lines.find((entry) => entry.includes("goal_provider"));
      expect(line).toBeTruthy();
      expect(line).not.toContain(secret);
      expect(line).not.toContain("Bearer");
      // The log stays diagnosable: the identifiers, the phase and a stable code.
      expect(line).toContain("goal_provider");
      expect(line).toContain("PROVIDER_ERROR");
      expect(line).toContain("errorType=");
      expect(paseo.createAgent).toHaveBeenCalledTimes(1);
    } finally {
      captured.restore();
      await dispose();
    }
  });

  it("leaves a canceled goal untouched when a late answer arrives", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-async-cancel-"));
    const paseo = deferredPaseo(root);
    const { handled, dispose } = await boot(root, values(root), paseo.api);
    const access = trackGoalAccess("goal_canceled");
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_canceled", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_canceled", workspaceId: scope, status: "clarifying",
        rawInput: "Ship the export", createdAt: "2026-12-03T00:00:00.000Z", clarificationPhase: "idle",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<GoalRecord>;
      const result = await withDeadline(answer({ workspaceId: scope, goalId: "goal_canceled", answer: "any answer" }));
      expect(result).not.toBe(TIMED_OUT);

      const action = handled.get("goal-agent.goal.action") as (input: { workspaceId: string; goalId: string; action: string }) => Promise<GoalRecord>;
      await action({ workspaceId: scope, goalId: "goal_canceled", action: "cancel" });
      const before = access.writes();
      // The counter has to start here: the boot, the answer and the cancel already read the Goal,
      // so an absolute count would be satisfied before the model ever answered.
      access.arm();
      paseo.settle({
        status: "idle",
        lastMessage: JSON.stringify({ kind: "proposal", summary: "导出 CSV 账本", restatement: "Ship the export", spec, assumptions: [] }),
      });
      // The background run reads the Goal before it decides whether to commit, so a read after
      // the model answered proves that the late answer was processed and refused.
      await waitUntil(async () => access.readsSinceArm() > 0, "the late answer was never processed");
      const stored = await store.read<GoalRecord>("goals", "goal_canceled");
      expect(stored?.status).toBe("canceled");
      expect(stored?.pendingSpec).toBeUndefined();
      expect(access.writes()).toBe(before);
    } finally {
      access.restore();
      await dispose();
    }
  });
});

describe("goal summary records", () => {
  it("reads a v1 record with a summary and a v2 record without one", () => {
    const legacy = GoalRecordSchema.parse({
      schemaVersion: 1, projectId: "proj_1", id: "g1", status: "clarifying",
      rawInput: "Add export", createdAt: "2026-12-03T00:00:00.000Z", summary: "旧记录摘要",
    });
    expect(legacy.summary).toBe("旧记录摘要");
    const current = GoalRecordSchema.parse({
      schemaVersion: 2, workspaceId: scope, id: "g2", status: "clarifying",
      rawInput: "Add export", createdAt: "2026-12-03T00:00:00.000Z",
    });
    expect(current.summary).toBeUndefined();
  });
});
