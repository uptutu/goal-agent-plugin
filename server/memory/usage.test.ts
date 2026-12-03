import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { MemoryRecord } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { retrieveMemories } from "./retrieval";
import { MemoryStore } from "./store";
import { MEMORY_USAGE_COLLECTION, MemoryUsageService, MAX_TRACE_ENTRIES } from "./usage";

const now = "2026-12-03T00:00:00.000Z";
const HEAD = "a".repeat(40);
const SCOPE = "wks_a";
const OTHER = "wks_b";

function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    schemaVersion: 1, id: "m1", scope: "project", workspaceId: SCOPE, rule: "Run the regression test",
    reason: "Missing verification", confidence: 0.9, tags: [], status: "active", version: 1, seenDates: [],
    projects: [SCOPE], evidenceRefs: [], fixRefs: [], sourceMemoryIds: [], usageCount: 0,
    createdAt: now, updatedAt: now, ...overrides,
  };
}

function goal(overrides: Partial<GoalRecord> = {}): GoalRecord {
  return {
    schemaVersion: 2, id: "goal_1", workspaceId: SCOPE, status: "running", rawInput: "ship it",
    spec: {
      title: "Ship", problem: "p", desiredOutcome: "o", nonGoals: [], users: [], constraints: [],
      acceptanceCriteria: [{ id: "ac1", description: "tests pass", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
      allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
    },
    specHash: "spec_1",
    acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] },
    ...overrides,
  } as unknown as GoalRecord;
}

function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "running", agentIds: [],
    specHash: "spec_1",
    plan: [], currentStep: "implement", startedAt: now, ownerWorkspaceId: SCOPE,
    ...overrides,
  } as unknown as WorkflowRun;
}

function evidence(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    schemaVersion: 1, id: "ev1", goalId: "goal_1", runId: "run_1", criterionId: "ac1", kind: "command",
    label: "tests", status: "passed", observedSha: HEAD, createdAt: now, summary: "ok", required: true,
    ...overrides,
  };
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "memory-usage-"));
  const globalRoot = await mkdtemp(join(tmpdir(), "memory-usage-global-"));
  const store = new StateStore(root);
  const globalStore = new StateStore(globalRoot);
  const memoryStore = new MemoryStore({ projectStore: store, globalStore });
  const service = new MemoryUsageService({ store, memoryStore, now: () => now });
  return { store, globalStore, memoryStore, service };
}

const retrieved = (record: MemoryRecord) => [{ record, score: 1, reasons: ["scope:project"], reason: "scope:project" }];

describe("memory usage selection", () => {
  it("does not regress counters or last-used time under concurrent refresh", async () => {
    const { service, store, memoryStore } = await harness();
    await memoryStore.write(memory());
    let releaseStats = () => {};
    let notifyStats = () => {};
    const paused = new Promise<void>(resolve => { notifyStats = resolve; });
    const released = new Promise<void>(resolve => { releaseStats = resolve; });
    const usageStats = service.usageStats.bind(service);
    vi.spyOn(service, "usageStats").mockImplementationOnce(async (...args) => {
      const stats = await usageStats(...args);
      notifyStats();
      await released;
      return stats;
    });
    const first = service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(memory()) });
    await paused;
    const later = "2026-12-03T01:00:00.000Z";
    await new MemoryUsageService({ store, memoryStore, now: () => later }).recordSelection({
      workspaceId: SCOPE, goal: goal(), run: run({ id: "run_2" }), memories: retrieved(memory()),
    });
    releaseStats();
    await first;
    expect((await memoryStore.read("m1", "project"))).toMatchObject({ usageCount: 2, lastUsedAt: later });
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(2);
  });
  it("prepares context without claiming injection", async () => {
    const { service, store, memoryStore } = await harness();
    await memoryStore.write(memory());
    const current = run();
    const prepared = await service.prepareSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: retrieved(memory()) });
    expect(prepared.selected).toHaveLength(1);
    expect(current.memoryTrace).toBeUndefined();
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toEqual([]);
    expect((await memoryStore.read("m1", "project"))?.usageCount).toBe(0);
    await prepared.recordInjection();
    expect(current.memoryTrace?.entries).toHaveLength(1);
  });

  it("repairs a counter after a durable ledger write and interrupted refresh", async () => {
    const { service, store, memoryStore } = await harness();
    await memoryStore.write(memory());
    const compareAndSwap = store.compareAndSwap.bind(store);
    let failRefresh = true;
    const spy = vi.spyOn(store, "compareAndSwap").mockImplementation(async (...args) => {
      if (args[0] === "memories" && failRefresh) {
        failRefresh = false;
        throw new Error("Interrupted refresh");
      }
      return compareAndSwap(...args);
    });
    const input = { workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(memory()) };
    await expect(service.recordSelection(input)).rejects.toThrow("Interrupted refresh");
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(1);
    expect((await memoryStore.read("m1", "project"))?.usageCount).toBe(0);
    spy.mockRestore();
    await new MemoryUsageService({ store, memoryStore }).recordSelection(input);
    expect((await memoryStore.read("m1", "project"))?.usageCount).toBe(1);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(1);
  });
  it("counts a memory once and records it on the run", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory());
    const current = run();
    const outcome = await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: retrieved(memory()) });

    expect(outcome.recorded).toEqual([{ memoryId: "m1", scope: "project", version: 1 }]);
    expect(outcome.selected).toHaveLength(1);
    expect(current.memoryTrace?.entries).toEqual([{ memoryId: "m1", scope: "project", version: 1 }]);
    const stored = await memoryStore.read("m1");
    expect(stored?.usageCount).toBe(1);
    expect(stored?.lastUsedAt).toBe(now);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(1);
  });

  it("counts a memory only once when the run is resumed", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory());
    const current = run();
    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: retrieved(memory()) });
    const again = await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: retrieved(memory()) });

    expect(again.recorded).toEqual([]);
    expect(again.selected).toHaveLength(1);
    expect(again.skipped[0]?.reason).toMatch(/already counted/);
    expect((await memoryStore.read("m1"))?.usageCount).toBe(1);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(1);
  });

  it("counts a new version of the same memory as a further use", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory());
    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(memory()) });
    await memoryStore.write(memory({ version: 2 }));
    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run({ id: "run_2" }), memories: retrieved(memory({ version: 2 })) });

    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(2);
    expect((await memoryStore.read("m1"))?.usageCount).toBe(2);
  });

  it("does not count memory of another workspace", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory({ workspaceId: OTHER, projects: [OTHER] }));
    const outcome = await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(memory({ workspaceId: OTHER, projects: [OTHER] })) });

    expect(outcome.recorded).toEqual([]);
    expect(outcome.selected).toEqual([]);
    expect(outcome.skipped[0]?.reason).toMatch(/another scope/);
    expect((await memoryStore.read("m1"))?.usageCount).toBe(0);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(0);
  });

  it("does not count a deprecated or a low-confidence memory", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory({ status: "deprecated" }));
    await memoryStore.write(memory({ id: "m2", confidence: 0.2 }));
    const outcome = await service.recordSelection({
      workspaceId: SCOPE, goal: goal(), run: run(),
      memories: [...retrieved(memory({ status: "deprecated" })), ...retrieved(memory({ id: "m2", confidence: 0.2 }))],
    });

    expect(outcome.selected).toEqual([]);
    expect(outcome.skipped.map((item) => item.reason)).toEqual([
      "the memory is not active",
      "the memory is not confident enough to count",
    ]);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(0);
  });

  it("does not count a memory whose version changed after the selection", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory({ version: 2 }));
    const outcome = await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(memory({ version: 1 })) });

    expect(outcome.recorded).toEqual([]);
    expect(outcome.selected).toEqual([]);
    expect(outcome.skipped[0]?.reason).toMatch(/changed after it was selected/);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(0);
  });

  it("does not count anything that was only searched", async () => {
    const { store, memoryStore } = await harness();
    await memoryStore.write(memory());
    await retrieveMemories({ store: memoryStore, workspaceId: SCOPE, globalMemoryMode: "read-only" });

    expect((await memoryStore.read("m1"))?.usageCount).toBe(0);
    expect((await memoryStore.read("m1"))?.lastUsedAt).toBeUndefined();
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(0);
  });

  it("records the use of a global memory per project and never rewrites the global record", async () => {
    const { store, memoryStore, globalStore, service } = await harness();
    const global = memory({ id: "g1", scope: "global", workspaceId: undefined, projects: [SCOPE, OTHER] });
    await memoryStore.write(global);
    const outcome = await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(global) });

    expect(outcome.recorded).toEqual([{ memoryId: "g1", scope: "global", version: 1 }]);
    const ledger = await store.list<{ memoryScope: string; workspaceId: string }>(MEMORY_USAGE_COLLECTION);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ memoryScope: "global", workspaceId: SCOPE });
    const untouched = await globalStore.read<MemoryRecord>("memories", "g1");
    expect(untouched?.usageCount).toBe(0);
    expect(untouched?.lastUsedAt).toBeUndefined();
  });

  it("keeps a project and a global record of the same id apart", async () => {
    const { store, memoryStore, globalStore, service } = await harness();
    await memoryStore.write(memory({ id: "same", scope: "project" }));
    await globalStore.write("memories", "same", memory({ id: "same", scope: "global", workspaceId: undefined }));
    const outcome = await service.recordSelection({
      workspaceId: SCOPE, goal: goal(), run: run(),
      memories: [...retrieved(memory({ id: "same", scope: "project" })), ...retrieved(memory({ id: "same", scope: "global", workspaceId: undefined }))],
    });

    expect(outcome.recorded).toEqual([
      { memoryId: "same", scope: "project", version: 1 },
      { memoryId: "same", scope: "global", version: 1 },
    ]);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(2);
  });

  it("refuses a run without an explicit owner", async () => {
    const { store, memoryStore, service } = await harness();
    await memoryStore.write(memory());
    const outcome = await service.recordSelection({
      workspaceId: SCOPE, goal: goal(), run: run({ ownerWorkspaceId: undefined }), memories: retrieved(memory()),
    });

    expect(outcome.recorded).toEqual([]);
    expect(outcome.selected).toEqual([]);
    expect(outcome.skipped[0]?.reason).toMatch(/not owned by this workspace/);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(0);
  });

  it("keeps the traced history when the trace is full", async () => {
    const { memoryStore, service } = await harness();
    const many = Array.from({ length: MAX_TRACE_ENTRIES }, (_, index) => memory({ id: `m${index}` }));
    for (const record of many) await memoryStore.write(record);
    const current = run();
    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: many.flatMap(retrieved) });
    await memoryStore.write(memory({ id: "later" }));

    const outcome = await service.recordSelection({
      workspaceId: SCOPE, goal: goal(), run: current, memories: retrieved(memory({ id: "later" })),
    });

    expect(outcome.trace.entries).toHaveLength(MAX_TRACE_ENTRIES);
    expect(outcome.trace.entries[0]).toEqual({ memoryId: "m0", scope: "project", version: 1 });
    expect(outcome.selected).toEqual([]);
    expect(outcome.recorded).toEqual([]);
    expect(outcome.skipped[0]?.reason).toBe("the run trace is full");
  });

  it("keeps the content a concurrent ingestion wrote when it refreshes the counters", async () => {
    const { memoryStore, service } = await harness();
    await memoryStore.write(memory());
    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run(), memories: retrieved(memory()) });
    await memoryStore.write(memory({ evidenceRefs: ["evidence:1"], updatedAt: "2026-12-04T00:00:00.000Z", usageCount: 1 }));

    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: run({ id: "run_2" }), memories: retrieved(memory()) });
    const stored = await memoryStore.read("m1");

    expect(stored?.evidenceRefs).toEqual(["evidence:1"]);
    expect(stored?.usageCount).toBe(2);
    expect(stored?.lastUsedAt).toBe(now);
  });

  it("bounds the trace and injects only the traced memories", async () => {
    const { memoryStore, service } = await harness();
    const many = Array.from({ length: MAX_TRACE_ENTRIES + 10 }, (_, index) => memory({ id: `m${index}` }));
    for (const record of many) await memoryStore.write(record);
    const current = run();
    const outcome = await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: many.flatMap(retrieved) });

    expect(current.memoryTrace?.entries).toHaveLength(MAX_TRACE_ENTRIES);
    expect(outcome.selected).toHaveLength(MAX_TRACE_ENTRIES);
    expect(outcome.trace.entries).toHaveLength(MAX_TRACE_ENTRIES);
  });
});

describe("memory usage outcome", () => {
  async function prepared() {
    const harness_ = await harness();
    const { store, memoryStore, service } = harness_;
    await memoryStore.write(memory());
    const current = run({ headSha: HEAD, verificationEvidenceIds: ["ev1", "review1"] });
    await store.write("runs", current.id, current);
    await store.write("evidence", "ev1", evidence());
    await store.write("evidence", "review1", evidence({ id: "review1", kind: "review", criterionId: undefined }));
    await service.recordSelection({ workspaceId: SCOPE, goal: goal(), run: current, memories: retrieved(memory()) });
    return { ...harness_, current };
  }

  it("records a passed run against the same head and evidence", async () => {
    const { service, current, store } = await prepared();
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("passed");
    expect(evaluation.headSha).toBe(HEAD);
    expect(evaluation.evidenceIds).toEqual(["ev1", "review1"]);
    const usage = (await store.list<{ outcome: string; outcomeHeadSha: string; outcomeEvidenceIds: string[]; attribution: string }>(MEMORY_USAGE_COLLECTION))[0];
    expect(usage.outcome).toBe("passed");
    expect(usage.outcomeHeadSha).toBe(HEAD);
    expect(usage.outcomeEvidenceIds).toEqual(["ev1", "review1"]);
    expect(usage.attribution).toBe("co-occurrence");
  });

  it("records a failed run", async () => {
    const { service, current, store } = await prepared();
    await store.write("evidence", "ev1", evidence({ status: "failed" }));
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("failed");
    expect((await store.list<{ outcome: string }>(MEMORY_USAGE_COLLECTION))[0]?.outcome).toBe("failed");
  });

  it("requires independent review even without an explicit review criterion", async () => {
    const { service, current, store } = await prepared();
    await store.write("runs", current.id, { ...current, verificationEvidenceIds: ["ev1"] });
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });
    expect(evaluation.outcome).toBe("not_run");
    expect(evaluation.reason).toMatch(/independent review/);
  });

  it("invalidates both summary and memory outcomes when the stored specification changes", async () => {
    const { service, current, store } = await prepared();
    await store.write("goals", "goal_1", goal({ specHash: "spec_2" }));
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });
    expect(evaluation.outcome).toBe("not_run");
    expect(evaluation.evaluated.every(item => item.outcome === "not_run")).toBe(true);
  });

  it("keeps the outcome not_run when a required criterion has no evidence", async () => {
    const { service, current, store } = await prepared();
    await store.write("evidence", "ev1", evidence({ criterionId: "other" }));
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("not_run");
    expect((await store.list<{ outcome: string }>(MEMORY_USAGE_COLLECTION))[0]?.outcome).toBe("not_run");
  });

  it("preserves not_run when a required check was explicitly skipped", async () => {
    const { service, current, store } = await prepared();
    await store.write("evidence", "ev1", evidence({ status: "not_run" }));
    expect((await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id })).outcome).toBe("not_run");
  });

  it("does not infer success without acceptance criteria", async () => {
    const { service, current } = await prepared();
    expect((await service.evaluateRun({
      workspaceId: SCOPE, goal: goal({ spec: undefined, acceptance: [] }), runId: current.id,
    })).outcome).toBe("not_run");
  });

  it("keeps the outcome not_run when the evidence is unknown", async () => {
    const { service, current, store } = await prepared();
    await store.delete("evidence", "ev1");
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("not_run");
    expect(evaluation.reason).toMatch(/missing/);
  });

  it("keeps the outcome not_run when the evidence belongs to another commit", async () => {
    const { service, current, store } = await prepared();
    await store.write("evidence", "ev1", evidence({ observedSha: "b".repeat(40) }));
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("not_run");
    expect(evaluation.reason).toMatch(/another commit/);
  });

  it("keeps the outcome not_run for evidence of another run", async () => {
    const { service, current, store } = await prepared();
    await store.write("evidence", "ev1", evidence({ runId: "run_other" }));
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("not_run");
    expect(evaluation.reason).toMatch(/another run or goal/);
  });

  it("invalidates the outcome when the head moves", async () => {
    const { service, current, store } = await prepared();
    await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });
    const moved = { ...current, headSha: "c".repeat(40) };
    await store.write("runs", current.id, moved);
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.outcome).toBe("not_run");
    expect(evaluation.invalidated).toHaveLength(1);
    expect((await store.list<{ outcome: string; outcomeHeadSha?: string }>(MEMORY_USAGE_COLLECTION))[0]?.outcomeHeadSha).toBe("c".repeat(40));
  });

  it("changes no memory and claims no causal improvement", async () => {
    const { service, current, memoryStore } = await prepared();
    await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });
    const stored = await memoryStore.read("m1");

    expect(stored?.confidence).toBe(0.9);
    expect(stored?.status).toBe("active");
    expect(stored?.version).toBe(1);
  });

  it("refuses to evaluate a run of another workspace", async () => {
    const { service, current } = await prepared();
    await expect(service.evaluateRun({ workspaceId: OTHER, goal: goal(), runId: current.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.evaluateRun({ workspaceId: SCOPE, goal: goal({ workspaceId: OTHER }), runId: current.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("evaluates nothing when the run never used memory", async () => {
    const { service, store } = await harness();
    const current = run({ headSha: HEAD, verificationEvidenceIds: ["ev1", "review1"] });
    await store.write("runs", current.id, current);
    await store.write("evidence", "ev1", evidence());
    await store.write("evidence", "review1", evidence({ id: "review1", kind: "review", criterionId: undefined }));
    const evaluation = await service.evaluateRun({ workspaceId: SCOPE, goal: goal(), runId: current.id });

    expect(evaluation.evaluated).toEqual([]);
    expect(evaluation.outcome).toBe("passed");
  });
});
