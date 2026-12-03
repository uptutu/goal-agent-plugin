import { describe, expect, it } from "vitest";
import { deliveryReportRpc } from "./delivery-rpc";

const scope = "project:v1:proj_1";
const at = "2026-12-03T00:00:00.000Z";

const report = {
  goalId: "goal_1",
  scope,
  goalStatus: "merged",
  requirement: { revision: 3, hash: "spec-hash-1", title: "Export the ledger" },
  run: { id: "run_1", attempt: 1, status: "merged", startedAt: at, finishedAt: at, baseSha: "b", headSha: "a" },
  headSha: "a",
  acceptance: [{
    criterionId: "c1",
    description: "the test suite passes",
    kind: "objective_gate",
    required: true,
    status: "passed",
    evidenceId: "ev_1",
    evidenceStatus: "passed",
    observedSha: "a",
    reason: "The criterion passed on the current HEAD.",
  }],
  review: { status: "passed", evidenceId: "ev_2", observedSha: "a", reason: "reviewed", entries: [] },
  delivery: {
    push: { kind: "push", status: "confirmed", branch: "goal/goal_1", prNumber: null, sha: "a", matchesHead: true, reason: "confirmed" },
    pullRequest: { kind: "pr", status: "confirmed", branch: "goal/goal_1", prNumber: 42, sha: "a", matchesHead: true, reason: "confirmed" },
    merge: { kind: "merge", status: "confirmed", branch: null, prNumber: 42, sha: "c", matchesHead: null, reason: "confirmed" },
  },
  deployment: { status: "not_run", reason: "unsupported" },
  operation: { status: "not_run", reason: "unsupported" },
  memory: { status: "not_run", attribution: "co-occurrence", entries: [], reason: "no memory usage" },
  gates: [{ id: "merge", status: "passed", reason: "confirmed" }],
  notEvaluatedGates: [{ id: "remote-head", reason: "not evaluated" }],
  overall: { status: "merged", reason: "merged", blockingGates: [] },
};

describe("the delivery dossier contract", () => {
  it("uses an SDK-valid RPC name", () => {
    expect(deliveryReportRpc.name).toBe("goal-agent.goal.delivery");
    expect(deliveryReportRpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
  });

  it("requires a project scope and a goal id", () => {
    expect(deliveryReportRpc.input.safeParse({ goalId: "goal_1" }).success).toBe(false);
    expect(deliveryReportRpc.input.safeParse({ workspaceId: scope }).success).toBe(false);
    expect(deliveryReportRpc.input.safeParse({ workspaceId: scope, goalId: "goal_1" }).success).toBe(true);
  });

  it("rejects a real workspace id where a project scope is required", () => {
    expect(deliveryReportRpc.input.safeParse({ workspaceId: "wks_a", goalId: "goal_1" }).success).toBe(false);
  });

  it("accepts a complete dossier", () => {
    expect(deliveryReportRpc.output.safeParse(report).success).toBe(true);
  });

  it("rejects a dossier without the memory section", () => {
    const { memory: _memory, ...withoutMemory } = report;
    expect(deliveryReportRpc.output.safeParse(withoutMemory).success).toBe(false);
  });

  it("rejects a dossier with an unknown overall state", () => {
    const parsed = deliveryReportRpc.output.safeParse({ ...report, overall: { status: "delivered", reason: "x", blockingGates: [] } });
    expect(parsed.success).toBe(false);
  });

  it("rejects a dossier that reports a deployment as anything but not_run", () => {
    const parsed = deliveryReportRpc.output.safeParse({ ...report, deployment: { status: "passed", reason: "x" } });
    expect(parsed.success).toBe(false);
  });
});
