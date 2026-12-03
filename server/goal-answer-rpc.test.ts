import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "./paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { GoalRecordSchema, type GoalRecord } from "../shared/model";
import { StateStore } from "./state/store";

type Hook = (input: unknown, context: { paseo: PaseoApi }) => Promise<void>;
type Handler = (input: never, context: { paseo: PaseoApi }) => Promise<unknown>;

const scope = "project:v1:proj_1";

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

function fakePaseo(root: string, options: { catalog?: "ready" | "empty" } = {}) {
  const createAgent = vi.fn(async () => ({
    id: "agent_1",
    waitForFinish: async () => ({ status: "idle", lastMessage: JSON.stringify({ kind: "questions", questions: ["Which scope?"] }) }),
    archive: async () => undefined,
    refresh: async () => ({ agent: { status: "idle" } }),
    lastUsage: null,
  }));
  const waitForReady = vi.fn(async () => ({
    entries: options.catalog === "empty" ? [] : [{ provider: "custom", label: "Custom", status: "ready", enabled: true, models: [{ id: "model/4", label: "Model 4" }] }],
  }));
  const workspace = { id: "wks_fresh", title: "Alpha", name: "alpha", projectId: "proj_1", projectDisplayName: "Alpha project", workspaceDirectory: root, projectRootPath: root, projectKind: "git", gitRuntime: { currentBranch: "main" }, background: false };
  const project = { projectId: "proj_1", projectKey: "alpha", projectDisplayName: "Alpha project", projectCustomName: null, projectCustomIconRevision: null, projectIconRevision: null, projectRootPath: root, projectKind: "git" };
  return {
    workspaces: {
      list: async () => ({ entries: [workspace], pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({ refresh: async () => ({ ...workspace, id }) }),
    },
    projects: { list: async () => ({ projects: [project] }) },
    providers: { snapshot: vi.fn(async () => ({ entries: [] })), waitForReady },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    agents: { create: createAgent },
  } as unknown as PaseoApi;
}

async function boot(root: string, values: Record<string, unknown>, paseo: PaseoApi) {
  const { handled, hooks, server } = harness(values);
  const dispose = contribute(server);
  await hooks[0]({}, { paseo });
  const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
  await select({ workspaceId: scope });
  return { handled, dispose };
}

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

describe("clarification answers through the RPC", () => {
  it("releases an interrupted request on boot and keeps its submitted answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-orphaned-answer-"));
    const paseo = fakePaseo(root);
    const values = { stateDir: root, defaultBranch: "main", workspaceDefaults: { provider: "custom/model/4", automationMode: "propose" } };
    await (await boot(root, values, paseo)).dispose();
    const store = new StateStore(root);
    const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "Recover this answer", skipped: false }];
    await store.write("goals", "interrupted", GoalRecordSchema.parse({
      schemaVersion: 2, id: "interrupted", workspaceId: scope, status: "clarifying", rawInput: "Clarify",
      createdAt: "2026-12-02T00:00:00.000Z", clarificationPhase: "understanding", clarificationRequestId: "previous-process",
      questionnaire, questionnaireAnswers: answers,
    }));
    const { handled, dispose } = await boot(root, values, paseo);
    try {
      expect(await store.read("goals", "interrupted")).toMatchObject({ status: "blocked", questionnaireAnswers: answers });
      const retry = handled.get("goal-agent.goal.retry-clarification") as (input: unknown) => Promise<GoalRecord>;
      await retry({ workspaceId: scope, goalId: "interrupted", provider: "custom/model/4" });
      // The retry answers as soon as the run is claimed; the agent is launched in the background.
      await vi.waitFor(() => expect(paseo.agents.create).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining("Recover this answer") })));
    } finally {
      await dispose();
    }
  });

  it("retries the submitted questionnaire on the new provider with the submitted answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-questionnaire-retry-"));
    const paseo = fakePaseo(root);
    const { handled, dispose } = await boot(root, {
      stateDir: root, defaultBranch: "main", workspaceDefaults: { provider: "custom/model/4", automationMode: "propose" },
    }, paseo);
    try {
      const store = new StateStore(root);
      const input = { workspaceId: scope, goalId: "goal_retry" };
      const answers = [{ questionId: "q1", selectedOptionIds: ["wide"], customResponse: "Submit the wider scope", skipped: false }];
      await store.write("goals", input.goalId, GoalRecordSchema.parse({
        schemaVersion: 2, id: input.goalId, workspaceId: scope, status: "clarifying", rawInput: "Clarify",
        createdAt: "2026-12-02T00:00:00.000Z", clarificationPhase: "answering", provider: "removed/model",
        questionnaire, questionnaireAnswers: [{ ...answers[0], selectedOptionIds: ["small"], customResponse: "Old draft" }],
      }));
      const submit = handled.get("goal-agent.goal.questionnaire") as (value: unknown) => Promise<GoalRecord>;
      // The submission is answered while the run is claimed; the unavailable provider only blocks
      // the Goal once the background run has tried the model.
      expect(await submit({ ...input, answers })).toMatchObject({ status: "clarifying", clarificationPhase: "understanding", questionnaireAnswers: answers });
      await vi.waitFor(async () => expect(await store.read("goals", input.goalId)).toMatchObject({ status: "blocked", questionnaireAnswers: answers }));
      const retry = handled.get("goal-agent.goal.retry-clarification") as (value: unknown) => Promise<GoalRecord>;
      await retry({ ...input, provider: "custom/model/4" });
      await vi.waitFor(() => expect(paseo.agents.create).toHaveBeenCalledWith(expect.objectContaining({
        config: expect.objectContaining({ provider: "custom/model/4" }),
        prompt: expect.stringContaining("Submit the wider scope"),
      })));
    } finally {
      await dispose();
    }
  });

  it("keeps both answers when two submissions arrive together", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-answer-"));
    const paseo = fakePaseo(root);
    const { handled, dispose } = await boot(root, {
      stateDir: root, defaultBranch: "main",
      workspaceDefaults: { provider: "custom/model/4", automationMode: "propose" },
    }, paseo);
    // Widening the write window makes both submissions read the same stored record.
    const originalWrite = StateStore.prototype.write;
    const writeSpy = vi.spyOn(StateStore.prototype, "write").mockImplementation(async function (this: StateStore, collection: string, id: string, value: unknown) {
      if (collection === "goals") await new Promise((resolve) => setTimeout(resolve, 25));
      await originalWrite.call(this, collection, id, value);
    });
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_answer", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_answer", workspaceId: scope, status: "clarifying",
        rawInput: "Clarify", createdAt: "2026-12-02T00:00:00.000Z", clarificationPhase: "answering",
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<unknown>;
      await Promise.all([
        answer({ workspaceId: scope, goalId: "goal_answer", answer: "first" }),
        answer({ workspaceId: scope, goalId: "goal_answer", answer: "second" }),
      ]);
      const stored = await store.read<GoalRecord>("goals", "goal_answer");
      expect([...(stored?.clarificationAnswers ?? [])].sort()).toEqual(["first", "second"]);
      expect(stored?.clarificationMessages.filter((message) => message.role === "user").map((message) => message.text).sort()).toEqual(["first", "second"]);
      expect(stored?.lastClarificationAnswer).toBeDefined();
    } finally {
      writeSpy.mockRestore();
      await dispose();
    }
  });

  it("keeps a recorded answer when the clarification claims the Goal afterwards", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-claim-"));
    const paseo = fakePaseo(root);
    const { handled, dispose } = await boot(root, {
      stateDir: root, defaultBranch: "main",
      workspaceDefaults: { provider: "custom/model/4", automationMode: "propose" },
    }, paseo);
    try {
      const store = new StateStore(root);
      await store.write("goals", "goal_claim", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_claim", workspaceId: scope, status: "clarifying",
        rawInput: "Clarify", createdAt: "2026-12-02T00:00:00.000Z", clarificationPhase: "answering",
        clarificationAnswers: ["earlier"],
      }));
      const answer = handled.get("goal-agent.goal.answer") as (input: { workspaceId: string; goalId: string; answer: string }) => Promise<unknown>;
      await answer({ workspaceId: scope, goalId: "goal_claim", answer: "later" });
      const stored = await store.read<GoalRecord>("goals", "goal_claim");
      expect(stored?.clarificationAnswers).toEqual(["earlier", "later"]);
      // The claim parks the Goal in `generating`; the background run returns it to `answering`.
      await vi.waitFor(async () => expect((await store.read<GoalRecord>("goals", "goal_claim"))?.clarificationPhase).toBe("answering"));
    } finally {
      await dispose();
    }
  });
});

describe("observe-mode drafts", () => {
  it("stores a Goal and a questionnaire draft without a provider check", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-draft-"));
    const paseo = fakePaseo(root, { catalog: "empty" });
    const { handled, dispose } = await boot(root, {
      stateDir: root, defaultBranch: "main",
      workspaceDefaults: { provider: "custom/model/4", automationMode: "observe" },
    }, paseo);
    try {
      const store = new StateStore(root);
      const create = handled.get("goal-agent.goal.create") as (input: { workspaceId: string; rawInput: string }) => Promise<GoalRecord>;
      const created = await create({ workspaceId: scope, rawInput: "Ship it" });
      expect(created).toMatchObject({ status: "clarifying" });
      expect((paseo as unknown as { providers: { waitForReady: ReturnType<typeof vi.fn> } }).providers.waitForReady).not.toHaveBeenCalled();

      await store.write("goals", "goal_draft", GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_draft", workspaceId: scope, status: "clarifying",
        rawInput: "Clarify", createdAt: "2026-12-02T00:00:00.000Z", clarificationPhase: "answering", questionnaire,
      }));
      const draft = handled.get("goal-agent.goal.questionnaire-draft") as (input: { workspaceId: string; goalId: string; answers: unknown[] }) => Promise<unknown>;
      await expect(draft({
        workspaceId: scope, goalId: "goal_draft",
        answers: [{ questionId: "q1", selectedOptionIds: ["small"], customResponse: "", skipped: false }],
      })).resolves.toBeDefined();
      expect(await store.read("goals", "goal_draft")).toMatchObject({
        questionnaireAnswers: [{ questionId: "q1", selectedOptionIds: ["small"] }],
      });
      expect((paseo as unknown as { providers: { waitForReady: ReturnType<typeof vi.fn> } }).providers.waitForReady).not.toHaveBeenCalled();
    } finally {
      await dispose();
    }
  });
});
