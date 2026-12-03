import { describe, expect, it } from "vitest";
import type { GoalSpec } from "./model";
import { goalCreateRpc, goalAnswerRpc, goalConfirmRpc, goalActionRpc, goalProposeRpc, goalQuestionnaireRpc, goalQuestionnaireDraftRpc, goalRecoveryRpc, riskApprovalRpc } from "./rpc";
import { settingsReadRpc, settingsSaveRpc } from "./settings-rpc";
import { goalSnapshotRpc } from "./snapshot";

const spec: GoalSpec = {
  title: "Export", problem: "No export", desiredOutcome: "CSV", nonGoals: [], users: [], constraints: [],
  acceptanceCriteria: [{ id: "ac1", description: "tests pass", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
  allowedPaths: ["src/export.ts"], forbiddenPaths: [".env"], requiredEvidence: ["test"], manualApprovalTriggers: [],
};

describe("RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [goalCreateRpc, goalAnswerRpc, goalConfirmRpc, goalActionRpc, goalProposeRpc, goalRecoveryRpc, riskApprovalRpc, settingsReadRpc, settingsSaveRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("requires workspaceId on goal creation", () => {
    const parsed = goalCreateRpc.input.safeParse({ rawInput: "x" });
    expect(parsed.success).toBe(false);
  });

  it("no longer accepts projectId on goal creation", () => {
    const parsed = goalCreateRpc.input.safeParse({ projectId: "project_1", rawInput: "x" });
    expect(parsed.success).toBe(false);
  });

  it("requires workspaceId on every goal RPC", () => {
    type RpcLike = { name: string; input: { safeParse: (value: unknown) => { success: boolean } } };
    const goalIdInputs: Array<[RpcLike, Record<string, unknown>]> = [
      [goalAnswerRpc, { goalId: "goal_1", answer: "a" }],
      [goalQuestionnaireDraftRpc, { goalId: "goal_1", answers: [] }],
      [goalQuestionnaireRpc, { goalId: "goal_1", answers: [{ questionId: "q1", selectedOptionIds: [], customResponse: "", skipped: false }] }],
      [goalConfirmRpc, { goalId: "goal_1", spec }],
      [goalActionRpc, { goalId: "goal_1", action: "pause" }],
      [goalActionRpc, { goalId: "goal_1", action: "archive" }],
      [goalProposeRpc, { goalId: "goal_1", spec }],
      [riskApprovalRpc, { goalId: "goal_1", decision: "approve", reason: "ok" }],
      [goalRecoveryRpc, { goalId: "goal_1", action: "continue", requestId: "request_1" }],
    ];
    for (const [rpc, input] of goalIdInputs) {
      expect(rpc.input.safeParse(input).success, `${rpc.name} must reject input without workspaceId`).toBe(false);
    }
  });

  it("accepts workspace-scoped goal RPC inputs", () => {
    expect(goalCreateRpc.input.safeParse({ workspaceId: "project:v1:proj_1", rawInput: "Ship it" }).success).toBe(true);
    expect(goalAnswerRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", answer: "a" }).success).toBe(true);
    expect(goalActionRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", action: "pause" }).success).toBe(true);
    for (const action of ["archive", "trash", "restore"]) {
      expect(goalActionRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", action }).success).toBe(true);
    }
    expect(goalConfirmRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", spec }).success).toBe(true);
    expect(riskApprovalRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", decision: "reject", reason: "too risky" }).success).toBe(true);
    expect(goalRecoveryRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", action: "continue", requestId: "request_1" }).success).toBe(true);
    expect(goalRecoveryRpc.input.safeParse({ workspaceId: "project:v1:proj_1", goalId: "goal_1", action: "continue", requestId: "../unsafe" }).success).toBe(false);
  });

  /**
   * The management scope is a **Project** scope. A stale client that still sends a real Paseo
   * Workspace ID must fail at the contract boundary instead of silently binding to something else.
   */
  it("rejects a real Workspace ID where a Project scope is required", () => {
    expect(goalCreateRpc.input.safeParse({ workspaceId: "wks_a", rawInput: "Ship it" }).success).toBe(false);
    expect(goalActionRpc.input.safeParse({ workspaceId: "wks_a", goalId: "goal_1", action: "pause" }).success).toBe(false);
    expect(goalSnapshotRpc.input.safeParse({ workspaceId: "wks_a" }).success).toBe(false);
  });

  /**
   * Phase 4 final contract: the dual-read window is closed. Every snapshot is Workspace-scoped, so
   * an omitted or empty `workspaceId` is a contract error rather than a legacy global read.
   */
  it("requires workspaceId for snapshots", () => {
    expect(goalSnapshotRpc.input.safeParse({}).success).toBe(false);
    expect(goalSnapshotRpc.input.safeParse({ workspaceId: "" }).success).toBe(false);
    expect(goalSnapshotRpc.input.safeParse({ workspaceId: "project:v1:proj_1" }).success).toBe(true);
  });

  it("no longer echoes a legacy projectId in the snapshot output", () => {
    const parsed = goalSnapshotRpc.output.safeParse({
      home: "/state",
      workspace: null,
      goals: [], proposals: [], runs: [],
      loop: { running: false, pid: null, lastTickAt: null, lastIntakeAt: null, lastRsiAt: null, builds: 0, merges: 0, proposals: 0 },
      metrics: { builds: 0, merges: 0, proposals: 0, failedRuns: 0, averageMergeDurationMs: null, notRunChecks: 0 },
      readAt: "2026-12-01T00:00:00.000Z",
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).not.toHaveProperty("projectId");
  });

  it("defaults organization metadata for legacy snapshot rows", () => {
    const parsed = goalSnapshotRpc.output.parse({
      home: "/state",
      project: null,
      goals: [{ id: "g1", owner: null, status: "failed", title: "Legacy", source: null, acceptance: [], allowPaths: [], forbidPaths: [], mergedSha: null, createdAt: null }],
      proposals: [], runs: [],
      loop: { running: false, pid: null, lastTickAt: null, lastIntakeAt: null, lastRsiAt: null, builds: 0, merges: 0, proposals: 0 },
      metrics: { builds: 0, merges: 0, proposals: 0, failedRuns: 0, averageMergeDurationMs: null, notRunChecks: 0 },
      readAt: "2026-12-03T00:00:00.000Z",
    });
    expect(parsed.goals[0]).toMatchObject({ archivedAt: null, deletedAt: null, resumeStatus: null });
  });
});
