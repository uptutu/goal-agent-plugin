import { describe, expect, it } from "vitest";
import type { EvidenceRow, ExecutionRow } from "../shared/snapshot";
import { goalAttemptEvidence } from "./goal-attempt-evidence";

const run = (id: string, attempt: number): ExecutionRow => ({
  id,
  goalId: "goal-a",
  attempt,
  status: "failed",
  baseSha: null,
  headSha: null,
  specHash: null,
  worktreePath: null,
  workspaceId: null,
  agentIds: [],
  currentStep: "verify",
  startedAt: `2026-12-0${attempt}T00:00:00.000Z`,
  finishedAt: `2026-12-0${attempt}T00:01:00.000Z`,
  stopReason: null,
  retryOfRunId: null,
  recoveryAction: null,
  recoveryDeliveryAvailable: false,
  plan: [],
});

const evidence = (id: string, runId: string, status: EvidenceRow["status"]): EvidenceRow => ({
  id,
  goalId: "goal-a",
  runId,
  kind: "command",
  label: id,
  status,
  summary: id,
  reason: null,
  required: true,
  observedSha: null,
  command: null,
});

describe("goal attempt evidence", () => {
  it("binds current evidence to the latest run and keeps prior evidence in history", () => {
    const grouped = goalAttemptEvidence(
      "goal-a",
      [run("run-old", 1), run("run-current", 2)],
      [evidence("old-failure", "run-old", "failed"), evidence("current-pass", "run-current", "passed")],
    );

    expect(grouped.current?.run.id).toBe("run-current");
    expect(grouped.current?.evidence.map((item) => item.id)).toEqual(["current-pass"]);
    expect(grouped.history).toMatchObject([{ run: { id: "run-old" }, evidence: [{ id: "old-failure" }] }]);
  });

  it("keeps evidence with unknown run ids separate from current and historical attempts", () => {
    const grouped = goalAttemptEvidence(
      "goal-a",
      [run("run-current", 2)],
      [evidence("old-failure", "deleted-run", "failed")],
    );

    expect(grouped.current?.evidence).toEqual([]);
    expect(grouped.history).toEqual([]);
    expect(grouped.unlinked.map((item) => item.id)).toEqual(["old-failure"]);
  });
});
