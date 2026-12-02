import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { GoalRecordSchema, type Effect, type GoalRecord, type WorkflowRun } from "../../shared/model";
import { StateStore } from "../state/store";
import { applyBlockedRecovery, planGoalExecution, prepareMergeRecovery } from "./recovery";

const now = "2026-12-01T01:00:00.000Z";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
let store: StateStore;

function goal(status: string): GoalRecord {
  return GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_1", workspaceId: "wks_1", status, rawInput: "x", specRevision: 1, createdAt: now });
}
function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return { schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "running", agentIds: [], currentStep: "implement", startedAt: now, ...overrides } as unknown as WorkflowRun;
}

beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "execution-recovery-")));
});

describe("planGoalExecution", () => {
  it("starts a fresh execution for a confirmed Goal", async () => {
    expect(await planGoalExecution({ store, goal: goal("approved") })).toEqual({ kind: "run" });
  });

  it("continues an interrupted run instead of replaying it", async () => {
    await store.write("runs", "run_1", run({ agentIds: ["agent_1"], worktreePath: "/wt" }));
    expect(await planGoalExecution({ store, goal: goal("running") })).toEqual({ kind: "resume-execution", runId: "run_1" });
  });

  it("resumes a verification on the recorded commit", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, baseSha: BASE, worktreePath: "/wt" }));
    const plan = await planGoalExecution({ store, goal: goal("verifying"), currentHeadSha: async () => HEAD });
    expect(plan).toEqual({ kind: "resume-verification", runId: "run_1", headSha: HEAD });
  });

  it("does not resume a verification when the worktree moved on", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, baseSha: BASE, worktreePath: "/wt" }));
    const plan = await planGoalExecution({ store, goal: goal("verifying"), currentHeadSha: async () => "c".repeat(40) });
    expect(plan.kind).toBe("block");
    expect((plan as { reason: string }).reason).toMatch(/cancel or reject/i);
  });

  it("does not resume a verification that already recorded an outbound effect", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, baseSha: BASE, worktreePath: "/wt" }));
    const effect: Effect = { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed" };
    await store.write("effects", effect.id, effect);
    const plan = await planGoalExecution({ store, goal: goal("verifying"), currentHeadSha: async () => HEAD });
    expect(plan.kind).toBe("block");
  });

  it("does not resume a verification without a recorded worktree", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, baseSha: BASE }));
    const plan = await planGoalExecution({ store, goal: goal("verifying"), currentHeadSha: async () => HEAD });
    expect(plan.kind).toBe("block");
  });

  it("continues the pull-request path of a Goal that waits for CI", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, baseSha: BASE, worktreePath: "/wt" }));
    expect(await planGoalExecution({ store, goal: goal("pr-open") })).toEqual({ kind: "resume-pr" });
    expect(await planGoalExecution({ store, goal: goal("reviewing") })).toEqual({ kind: "resume-pr" });
  });

  it("leaves a recorded merge to the state recovery", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, worktreePath: "/wt" }));
    const effect: Effect = { schemaVersion: 1, id: "goal_1-merge", goalId: "goal_1", kind: "merge", status: "pending", prNumber: 7 };
    await store.write("effects", effect.id, effect);
    expect((await planGoalExecution({ store, goal: goal("merging") })).kind).toBe("skip");
  });

  /**
   * The merge effect is written before the merge is issued. A `merging` Goal without that
   * effect was interrupted in between, so nothing was merged and the delivery is continued.
   */
  it("dispatches a merge that was interrupted before its effect was recorded", async () => {
    await store.write("runs", "run_1", run({ headSha: HEAD, worktreePath: "/wt" }));
    const plan = await planGoalExecution({ store, goal: goal("merging") });
    expect(plan).toEqual({ kind: "resume-merge", runId: "run_1" });
  });

  it("blocks a merge whose commit was never recorded", async () => {
    await store.write("runs", "run_1", run({ worktreePath: "/wt" }));
    const plan = await planGoalExecution({ store, goal: goal("merging") });
    expect(plan.kind).toBe("block");
    expect((plan as { reason: string }).reason).toMatch(/cancel or reject/i);
  });

  it("skips a Goal that is not waiting for work", async () => {
    expect((await planGoalExecution({ store, goal: goal("draft") })).kind).toBe("skip");
  });
});

describe("applyBlockedRecovery", () => {
  it("blocks the Goal with the reason and records it", async () => {
    const current = goal("verifying");
    await store.write("goals", current.id, current);
    const blocked = await applyBlockedRecovery({ store, goal: current, reason: "verification cannot be resumed", now: () => now });
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.blockedReason).toBe("verification cannot be resumed");
    expect(await store.list("events")).toContainEqual(expect.objectContaining({ action: "recovery.execution.blocked", goalId: current.id }));
  });

  it("never rewrites a Goal that already moved on", async () => {
    const current = goal("verifying");
    await store.write("goals", current.id, { ...current, status: "pr-open" });
    const blocked = await applyBlockedRecovery({ store, goal: current, reason: "too late", now: () => now });
    expect(blocked?.status).toBe("pr-open");
    expect(await store.list("events")).toEqual([]);
  });
});

describe("prepareMergeRecovery", () => {
  it("returns a merging Goal to the pull-request stage", async () => {
    const current = { ...goal("merging"), mergeReadyAt: "2026-12-01T02:00:00.000Z" } as GoalRecord;
    await store.write("goals", current.id, current);
    const restored = await prepareMergeRecovery({ store, goal: current, now: () => now });
    expect(restored?.status).toBe("pr-open");
    expect(restored?.mergeReadyAt).toBe("2026-12-01T02:00:00.000Z");
    expect((await store.read<GoalRecord>("goals", current.id))?.status).toBe("pr-open");
    expect(await store.list("events")).toContainEqual(expect.objectContaining({ action: "recovery.execution.merge-restart", goalId: current.id }));
  });

  it("never rewrites a Goal that is not merging any more", async () => {
    const current = goal("pr-open");
    await store.write("goals", current.id, current);
    const restored = await prepareMergeRecovery({ store, goal: current, now: () => now });
    expect(restored?.status).toBe("pr-open");
    expect(await store.list("events")).toEqual([]);
  });
});
