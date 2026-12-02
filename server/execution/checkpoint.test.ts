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

  it("merges later handles into the checkpoint of the same run", async () => {
    const run = makeRun();
    await service.record(run, { runId: run.id, goalId: run.goalId, executionWorkspaceId: "ws1", worktreePath: "/wt", stage: "planning" });
    await service.record(run, { runId: run.id, goalId: run.goalId, plannerAgentId: "planner_1", stage: "planning" });
    const checkpoint = await service.record(run, { runId: run.id, goalId: run.goalId, implementationAgentId: "agent_1", stage: "implementing" });
    expect(checkpoint).toMatchObject({ executionWorkspaceId: "ws1", worktreePath: "/wt", plannerAgentId: "planner_1", implementationAgentId: "agent_1", stage: "implementing" });
  });

  it("finds the newest checkpoint of a Goal across attempts", async () => {
    await service.record(makeRun({ id: "run_1", attempt: 1 }), { runId: "run_1", goalId: "goal_1", stage: "planning" });
    clock = () => "2026-12-01T02:00:00.000Z";
    await service.record(makeRun({ id: "run_2", attempt: 2 }), { runId: "run_2", goalId: "goal_1", stage: "implementing" });
    expect(await service.latestForGoal("goal_1")).toMatchObject({ runId: "run_2" });
    expect(await service.latestForGoal("goal_2")).toBeNull();
  });
});
