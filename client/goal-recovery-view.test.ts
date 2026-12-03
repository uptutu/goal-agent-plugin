import { describe, expect, it } from "vitest";
import type { GoalRecoveryFacts, GoalRecoveryRunFacts } from "../shared/goal-recovery";
import { goalRecoveryViewState } from "./goal-recovery-view";

const failedGoal: GoalRecoveryFacts = { status: "failed", specHash: "spec-hash" };
const finishedRun: GoalRecoveryRunFacts = {
  id: "run-current",
  status: "failed",
  finishedAt: "2026-12-03T01:00:00.000Z",
  headSha: "a".repeat(40),
  specHash: "spec-hash",
  worktreePath: "/workspace/goal",
  currentStep: "verify",
  recoveryDeliveryAvailable: false,
};

describe("goal recovery view state", () => {
  it("offers implementation and verification retries after verification fails without PR facts", () => {
    expect(goalRecoveryViewState(failedGoal, finishedRun).actions).toEqual([
      "retry-implementation",
      "retry-verification",
    ]);
  });

  it("offers delivery retry only when the snapshot confirms a recovery source", () => {
    expect(goalRecoveryViewState(failedGoal, {
      ...finishedRun,
      currentStep: "delivery",
      recoveryDeliveryAvailable: true,
    }).actions).toEqual([
      "retry-implementation",
      "retry-verification",
      "retry-delivery",
    ]);
  });

  it("offers continuing the same unfinished run without turning cancellation into an automatic retry", () => {
    const state = goalRecoveryViewState(
      { ...failedGoal, status: "blocked" },
      { ...finishedRun, status: "running", finishedAt: null },
    );
    expect(state.actions).toEqual(["continue"]);
    expect(goalRecoveryViewState({ ...failedGoal, status: "canceled" }, finishedRun).actions).not.toContain("continue");
  });

  it("hides recovery actions for archived and trashed goals until restored", () => {
    expect(goalRecoveryViewState({ ...failedGoal, archivedAt: "2026-12-03T00:00:00.000Z" }, finishedRun)).toMatchObject({
      actions: [],
      needsRestore: true,
    });
    expect(goalRecoveryViewState({ ...failedGoal, deletedAt: "2026-12-03T00:00:00.000Z" }, finishedRun)).toMatchObject({
      actions: [],
      needsRestore: true,
    });
  });

  it("keeps recovery actions available after permission or remote-result stop reasons", () => {
    expect(goalRecoveryViewState({ ...failedGoal, status: "blocked" }, {
      ...finishedRun,
      status: "blocked",
      finishedAt: null,
      stopReason: "Permission required",
    }).actions).toEqual(["continue"]);
    expect(goalRecoveryViewState({ ...failedGoal, status: "canceled" }, {
      ...finishedRun,
      stopReason: "Remote delivery result unknown",
      currentStep: "delivery",
      recoveryDeliveryAvailable: true,
    }).actions).toEqual(["retry-implementation", "retry-verification", "retry-delivery"]);
  });
});
