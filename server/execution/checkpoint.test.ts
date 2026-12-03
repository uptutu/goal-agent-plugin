import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { WorkflowRun } from "../../shared/model";
import { StateStore } from "../state/store";
import { ExecutionCheckpointService } from "./checkpoint";

const now = "2026-12-01T01:00:00.000Z";
let store: StateStore;
let service: ExecutionCheckpointService;
let clock: () => string;

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "running",
    agentIds: [], currentStep: "implement", startedAt: now, ...overrides,
  } as unknown as WorkflowRun;
}

beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "checkpoint-")));
  clock = () => now;
  service = new ExecutionCheckpointService({ store, now: () => clock() });
});

describe("ExecutionCheckpointService", () => {
  it("records the execution worktree before the planner starts", async () => {
    const run = makeRun();
    await service.record(run, { runId: run.id, goalId: run.goalId, executionWorkspaceId: "ws1", worktreePath: "/repo/.worktrees/goal_1", stage: "planning" });
    const checkpoint = await service.get(run.id);
    expect(checkpoint).toMatchObject({ executionWorkspaceId: "ws1", worktreePath: "/repo/.worktrees/goal_1", stage: "planning" });
  });

  it("keeps the run record in step with the checkpoint", async () => {
    const run = makeRun();
    await service.record(run, { runId: run.id, goalId: run.goalId, executionWorkspaceId: "ws1", worktreePath: "/wt", stage: "planning" });
    run.agentIds = ["planner_1"];
    await service.record(run, { runId: run.id, goalId: run.goalId, plannerAgentId: "planner_1", stage: "planning" });
    const stored = await store.read<WorkflowRun>("runs", run.id);
    expect(stored?.agentIds).toEqual(["planner_1"]);
    expect(stored?.worktreePath).toBe("/wt");
  });

  it("re-reads and preserves a cancellation committed between checkpoint read and run write", async () => {
    const run = makeRun();
    await store.write("runs", run.id, run);
    const compareAndSwap = store.compareAndSwap.bind(store);
    let injectStop = true;
    store.compareAndSwap = async <T>(collection: string, id: string, matches: (current: T | null) => boolean, value: T) => {
      if (collection === "runs" && injectStop) {
        injectStop = false;
        await store.write("runs", id, { ...run, status: "canceled", stopReason: "Canceled by user", finishedAt: now });
      }
      return compareAndSwap(collection, id, matches, value);
    };
    await service.record(run, { runId: run.id, goalId: run.goalId, implementationAgentId: "late_agent", stage: "implementing" });
    expect(await store.read<WorkflowRun>("runs", run.id)).toMatchObject({
      status: "canceled", stopReason: "Canceled by user", finishedAt: now, agentIds: [],
    });
  });

  it("merges later handles into the checkpoint of the same run", async () => {
    const run = makeRun();
    await service.record(run, { runId: run.id, goalId: run.goalId, executionWorkspaceId: "ws1", worktreePath: "/wt", stage: "planning" });
    await service.record(run, { runId: run.id, goalId: run.goalId, plannerAgentId: "planner_1", stage: "planning" });
    const checkpoint = await service.record(run, { runId: run.id, goalId: run.goalId, implementationAgentId: "agent_1", stage: "implementing" });
    expect(checkpoint).toMatchObject({ executionWorkspaceId: "ws1", worktreePath: "/wt", plannerAgentId: "planner_1", implementationAgentId: "agent_1", stage: "implementing" });
  });

  it("durably preserves a late Agent handle and uncertainty until a confirmed stop clears intent", async () => {
    const run = makeRun();
    await service.record(run, {
      runId: run.id, goalId: run.goalId, pendingAgentLaunch: "implementation", stage: "implementing",
    });
    run.agentIds = ["late_agent"];
    await service.record(run, {
      runId: run.id, goalId: run.goalId, implementationAgentId: "late_agent",
      pendingAgentLaunchReason: "stop network unavailable",
    });
    expect(await service.get(run.id)).toMatchObject({
      implementationAgentId: "late_agent",
      pendingAgentLaunch: "implementation",
      pendingAgentLaunchReason: "stop network unavailable",
    });
    expect(await store.read<WorkflowRun>("runs", run.id)).toMatchObject({ agentIds: ["late_agent"] });

    await service.record(run, {
      runId: run.id, goalId: run.goalId, pendingAgentLaunch: null, pendingAgentLaunchReason: null,
    });
    expect(await service.get(run.id)).toMatchObject({ implementationAgentId: "late_agent" });
    expect(await service.get(run.id)).not.toHaveProperty("pendingAgentLaunch");
    expect(await service.get(run.id)).not.toHaveProperty("pendingAgentLaunchReason");
    expect(await store.read<WorkflowRun>("runs", run.id)).toMatchObject({ agentIds: ["late_agent"] });
  });

  it("finds the newest checkpoint of a Goal across attempts", async () => {
    await service.record(makeRun({ id: "run_1", attempt: 1 }), { runId: "run_1", goalId: "goal_1", stage: "planning" });
    clock = () => "2026-12-01T02:00:00.000Z";
    await service.record(makeRun({ id: "run_2", attempt: 2 }), { runId: "run_2", goalId: "goal_1", stage: "implementing" });
    expect(await service.latestForGoal("goal_1")).toMatchObject({ runId: "run_2" });
    expect(await service.latestForGoal("goal_2")).toBeNull();
  });
});
