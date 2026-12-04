import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema, type GoalRecord, type GoalSpec, type WorkflowRun } from "../../shared/model";
import { StateStore } from "../state/store";
import { GoalRecoveryService } from "./recovery";

const now = "2026-12-03T10:00:00.000Z";
const scope = "project:v1:proj_a";
const spec: GoalSpec = {
  title: "Export",
  problem: "No export",
  desiredOutcome: "CSV export",
  nonGoals: [],
  users: [],
  constraints: [],
  acceptanceCriteria: [{
    id: "ac_export",
    description: "Export CSV",
    kind: "objective_gate",
    command: ["npm", "test"],
    expectedExitCode: 0,
    requiredArtifacts: [],
    appliesToPaths: [],
    required: true,
  }],
  allowedPaths: ["src/export.ts"],
  forbiddenPaths: [],
  requiredEvidence: ["tests"],
  manualApprovalTriggers: [],
};

async function setup(overrides: Partial<GoalRecord> = {}, runOverrides: Partial<WorkflowRun> = {}) {
  const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-recovery-")));
  const goal = GoalRecordSchema.parse({
    schemaVersion: 2,
    id: "goal_recover",
    workspaceId: scope,
    status: "failed",
    rawInput: "Add export",
    spec,
    specHash: "spec_hash_1",
    specRevision: 1,
    createdAt: now,
    ...overrides,
  });
  await store.write("goals", goal.id, goal);
  const run = WorkflowRunSchema.parse({
    schemaVersion: 1,
    id: "run_old",
    goalId: goal.id,
    attempt: 1,
    status: "failed",
    currentStep: "implement",
    startedAt: now,
    finishedAt: now,
    specHash: goal.specHash,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    worktreePath: "/repo/.worktrees/goal_recover",
    ...runOverrides,
  });
  await store.write("runs", run.id, run);
  const service = new GoalRecoveryService({ store, now: () => now });
  return { store, goal, run, service };
}

describe("GoalRecoveryService", () => {
  it("preflights stopped state and execution locks before remote effect reconciliation", async () => {
    const active = await setup({ status: "running" }, { status: "running", finishedAt: undefined });
    await expect(active.service.assertRequestCanBeReconciled({
      workspaceId: scope, goalId: active.goal.id, action: "retry-implementation", requestId: "active_preflight",
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

    const locked = await setup({ status: "paused", resumeStatus: "running" }, { status: "paused", finishedAt: undefined });
    await locked.store.write("locks", locked.goal.id, {
      executionId: "live_execution", goalId: locked.goal.id, step: "run",
      leaseExpiresAt: "2026-12-03T10:05:00.000Z", status: "pending",
    });
    await expect(locked.service.assertRequestCanBeReconciled({
      workspaceId: scope, goalId: locked.goal.id, action: "continue", requestId: "locked_preflight", sourceRunId: locked.run.id,
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("allows effect reconciliation only after a stopped recoverable request passes preflight", async () => {
    const stopped = await setup({ status: "failed" });
    await expect(stopped.service.assertRequestCanBeReconciled({
      workspaceId: scope, goalId: stopped.goal.id, action: "retry-implementation", requestId: "stopped_preflight",
      sourceRunId: stopped.run.id,
    })).resolves.toBe(true);
  });

  it("persists a deterministic retry intent and restores it idempotently after service restart", async () => {
    const { store, goal, run, service } = await setup({ status: "canceled" });
    const first = await service.request({
      workspaceId: scope, goalId: goal.id, action: "retry-implementation", requestId: "recover_1", sourceRunId: run.id,
    });
    const restarted = new GoalRecoveryService({ store, now: () => "2026-12-03T10:01:00.000Z" });
    const repeated = await restarted.request({
      workspaceId: scope, goalId: goal.id, action: "retry-implementation", requestId: "recover_1", sourceRunId: run.id,
    });
    expect(first.recoveryRequest).toMatchObject({
      id: "recover_1",
      action: "retry-implementation",
      sourceRunId: run.id,
      specHash: goal.specHash,
    });
    expect(first.recoveryRequest?.targetRunId).toMatch(/^retry_[a-f0-9]{64}$/);
    expect(repeated.recoveryRequest).toEqual(first.recoveryRequest);
    expect(repeated.status).toBe("approved");
    expect((await store.list<{ action?: string }>("events")).filter(event => event.action === "goal.recovery.request")).toHaveLength(1);
  });

  it("allows only one of two concurrent recovery requests to win", async () => {
    const { goal, run, service } = await setup();
    const requests = await Promise.allSettled([
      service.request({ workspaceId: scope, goalId: goal.id, action: "retry-implementation", requestId: "recover_a", sourceRunId: run.id }),
      service.request({ workspaceId: scope, goalId: goal.id, action: "retry-implementation", requestId: "recover_b", sourceRunId: run.id }),
    ]);
    expect(requests.filter(request => request.status === "fulfilled")).toHaveLength(1);
  });

  it("keeps continue on the same unfinished run and requires a stopped goal", async () => {
    const { goal, run, service } = await setup(
      { status: "paused", resumeStatus: "running" },
      { status: "paused", finishedAt: undefined },
    );
    const continued = await service.request({
      workspaceId: scope, goalId: goal.id, action: "continue", requestId: "continue_1", sourceRunId: run.id,
    });
    expect(continued.recoveryRequest?.targetRunId).toBe(run.id);
    expect(continued.status).toBe("running");

    const active = await setup({ status: "running" }, { status: "running", finishedAt: undefined });
    await expect(active.service.request({
      workspaceId: scope, goalId: active.goal.id, action: "continue", requestId: "continue_active", sourceRunId: active.run.id,
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("permits a recovered unknown lease but rejects a live unknown or pending execution lock", async () => {
    const recovered = await setup({ status: "paused", resumeStatus: "running" }, { status: "paused", finishedAt: undefined });
    await recovered.store.write("locks", recovered.goal.id, {
      executionId: "recovered", goalId: recovered.goal.id, step: "run", leaseExpiresAt: now, status: "unknown",
    });
    await expect(recovered.service.request({
      workspaceId: scope, goalId: recovered.goal.id, action: "continue", requestId: "recovered_1", sourceRunId: recovered.run.id,
    })).resolves.toMatchObject({ status: "running" });

    for (const status of ["pending", "unknown"] as const) {
      const blocked = await setup({ status: "paused", resumeStatus: "running" }, { status: "paused", finishedAt: undefined });
      await blocked.store.write("locks", blocked.goal.id, {
        executionId: `lock_${status}`,
        goalId: blocked.goal.id,
        step: "run",
        leaseExpiresAt: "2026-12-03T10:05:00.000Z",
        status,
      });
      await expect(blocked.service.request({
        workspaceId: scope, goalId: blocked.goal.id, action: "continue", requestId: `locked_${status}`, sourceRunId: blocked.run.id,
      })).rejects.toMatchObject({ code: status === "pending" ? "INVALID_TRANSITION" : "EFFECT_UNKNOWN" });
    }
  });

  it("requires explicit retry after cancellation and preserves clarification before confirmation", async () => {
    const canceled = await setup({ status: "canceled" });
    await expect(canceled.service.request({
      workspaceId: scope, goalId: canceled.goal.id, action: "continue", requestId: "continue_canceled", sourceRunId: canceled.run.id,
    })).rejects.toThrow(/explicit retry/i);
    await expect(canceled.service.request({
      workspaceId: scope, goalId: canceled.goal.id, action: "retry-implementation", requestId: "retry_canceled", sourceRunId: canceled.run.id,
    })).resolves.toMatchObject({ status: "approved" });

    const preconfirmation = await setup({
      status: "paused",
      resumeStatus: "clarifying",
      spec: undefined,
      specHash: undefined,
      questionnaire: {
        schemaVersion: 1,
        questions: [{
          id: "q1",
          title: "What should be counted?",
          firstPrinciples: "The count defines the result.",
          decisionImpact: "It changes the acceptance result.",
          kind: "text",
          options: [
            { id: "one", label: "One heading level", benefits: "Narrow count", costs: "Less complete", risks: "Misses nested headings" },
            { id: "all", label: "All heading levels", benefits: "Full outline", costs: "More output", risks: "Can be noisy" },
          ],
          recommendedOptionId: null,
          recommendationReason: "Need the user's choice.",
          reversibility: "easy",
          required: true,
        }],
      },
      questionnaireAnswers: [{ questionId: "q1", selectedOptionIds: ["csv"], customResponse: "", skipped: false }],
    });
    await preconfirmation.store.delete("runs", preconfirmation.run.id);
    const continued = await preconfirmation.service.request({
      workspaceId: scope, goalId: preconfirmation.goal.id, action: "continue", requestId: "clarify_1",
    });
    expect(continued.status).toBe("clarifying");
    expect(continued.questionnaireAnswers).toEqual([{ questionId: "q1", selectedOptionIds: ["csv"], customResponse: "", skipped: false }]);
  });

  it("rejects delivery retry when a verify-failed source only records a HEAD", async () => {
    const failed = await setup({}, {
      currentStep: "verify",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      worktreePath: "/repo/.worktrees/goal_recover",
      verificationEvidenceIds: ["evidence_1", "review_1"],
    });
    await expect(failed.service.request({
      workspaceId: scope,
      goalId: failed.goal.id,
      action: "retry-delivery",
      requestId: "delivery_without_pr",
      sourceRunId: failed.run.id,
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("rejects a pending PR until explicit effect reconciliation verifies it", async () => {
    const pending = await setup({}, {
      currentStep: "review",
      verificationEvidenceIds: ["evidence_1", "review_1"],
    });
    await pending.store.write("effects", `${pending.goal.id}-pr`, {
      schemaVersion: 1, id: `${pending.goal.id}-pr`, goalId: pending.goal.id,
      kind: "pr", status: "pending", sha: pending.run.headSha,
    });
    await expect(pending.service.request({
      workspaceId: scope,
      goalId: pending.goal.id,
      action: "retry-delivery",
      requestId: "delivery_pending_pr",
      sourceRunId: pending.run.id,
    })).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
  });

  it("accepts delivery retry with a confirmed PR, push, and current source evidence", async () => {
    const eligible = await setup({}, {
      currentStep: "checks",
      baseSha: "b".repeat(40),
      verificationEvidenceIds: ["evidence_1"],
    });
    await eligible.store.write("effects", `${eligible.goal.id}-push`, {
      schemaVersion: 1, id: `${eligible.goal.id}-push`, goalId: eligible.goal.id,
      kind: "push", status: "confirmed", sha: eligible.run.headSha,
    });
    await eligible.store.write("effects", `${eligible.goal.id}-pr`, {
      schemaVersion: 1, id: `${eligible.goal.id}-pr`, goalId: eligible.goal.id,
      kind: "pr", status: "confirmed", sha: eligible.run.headSha, prNumber: 42,
    });
    await eligible.store.write("evidence", "evidence_1", {
      schemaVersion: 1, id: "evidence_1", goalId: eligible.goal.id, runId: eligible.run.id,
      criterionId: "ac_export", kind: "command", label: "verification", status: "passed", observedSha: eligible.run.headSha, required: true,
    });
    await eligible.store.write("evidence", "review_1", {
      schemaVersion: 1, id: "review_1", goalId: eligible.goal.id, runId: eligible.run.id,
      kind: "review", label: "Independent review", status: "passed", observedSha: eligible.run.headSha, required: true,
    });
    await eligible.store.write("evidence", "optional_1", {
      schemaVersion: 1, id: "optional_1", goalId: eligible.goal.id, runId: eligible.run.id,
      kind: "command", label: "optional", status: "not_run", required: false,
    });
    const source = await eligible.store.read<WorkflowRun>("runs", eligible.run.id);
    if (!source) throw new Error("Expected source run");
    await eligible.store.write("runs", source.id, {
      ...source,
      verificationEvidenceIds: ["evidence_1", "review_1", "optional_1"],
    });
    await expect(eligible.service.request({
      workspaceId: scope,
      goalId: eligible.goal.id,
      action: "retry-delivery",
      requestId: "delivery_confirmed",
      sourceRunId: eligible.run.id,
    })).resolves.toMatchObject({ recoveryRequest: { action: "retry-delivery" } });
  });

  it("accepts delivery retry from a reviewed push when PR creation did not complete", async () => {
    const eligible = await setup({}, {
      currentStep: "review",
      baseSha: "b".repeat(40),
      verificationEvidenceIds: ["evidence_1", "review_1", "optional_1"],
    });
    await eligible.store.write("effects", `${eligible.goal.id}-push`, {
      schemaVersion: 1, id: `${eligible.goal.id}-push`, goalId: eligible.goal.id,
      kind: "push", status: "confirmed", sha: eligible.run.headSha,
    });
    await eligible.store.write("evidence", "evidence_1", {
      schemaVersion: 1, id: "evidence_1", goalId: eligible.goal.id, runId: eligible.run.id,
      criterionId: "ac_export", kind: "command", label: "verification", status: "passed", observedSha: eligible.run.headSha, required: true,
    });
    await eligible.store.write("evidence", "review_1", {
      schemaVersion: 1, id: "review_1", goalId: eligible.goal.id, runId: eligible.run.id,
      kind: "review", label: "Independent review", status: "passed", observedSha: eligible.run.headSha, required: true,
    });
    await eligible.store.write("evidence", "optional_1", {
      schemaVersion: 1, id: "optional_1", goalId: eligible.goal.id, runId: eligible.run.id,
      kind: "command", label: "optional", status: "not_run", required: false,
    });

    await expect(eligible.service.request({
      workspaceId: scope,
      goalId: eligible.goal.id,
      action: "retry-delivery",
      requestId: "delivery_after_push",
      sourceRunId: eligible.run.id,
    })).resolves.toMatchObject({
      status: "pr-open",
      recoveryRequest: { action: "retry-delivery", sourceRunId: eligible.run.id },
    });
  });

  it("accepts delivery retry when an attempted PR was verified absent", async () => {
    const eligible = await setup({}, {
      currentStep: "checks",
      baseSha: "b".repeat(40),
      verificationEvidenceIds: ["evidence_1", "review_1"],
    });
    await eligible.store.write("effects", `${eligible.goal.id}-push`, {
      schemaVersion: 1, id: `${eligible.goal.id}-push`, goalId: eligible.goal.id,
      kind: "push", status: "confirmed", sha: eligible.run.headSha,
    });
    await eligible.store.write("effects", `${eligible.goal.id}-pr`, {
      schemaVersion: 1, id: `${eligible.goal.id}-pr`, goalId: eligible.goal.id,
      kind: "pr", status: "failed", sha: eligible.run.headSha,
      reconciliation: { result: "verified-absent" },
    });
    await eligible.store.write("evidence", "evidence_1", {
      schemaVersion: 1, id: "evidence_1", goalId: eligible.goal.id, runId: eligible.run.id,
      criterionId: "ac_export", kind: "command", label: "verification", status: "passed", observedSha: eligible.run.headSha, required: true,
    });
    await eligible.store.write("evidence", "review_1", {
      schemaVersion: 1, id: "review_1", goalId: eligible.goal.id, runId: eligible.run.id,
      kind: "review", label: "Independent review", status: "passed", observedSha: eligible.run.headSha, required: true,
    });

    await expect(eligible.service.request({
      workspaceId: scope,
      goalId: eligible.goal.id,
      action: "retry-delivery",
      requestId: "delivery_after_verified_absence",
      sourceRunId: eligible.run.id,
    })).resolves.toMatchObject({ recoveryRequest: { action: "retry-delivery" } });
  });

  it.each(["push", "wrong-branch", "wrong-head", "unreconciled", "pending", "unknown", "missing-review", "later-effect", "later-step"] as const)(
    "requires a verified-absent push and complete source evidence (%s)",
    async scenario => {
      const { goal, run, store, service } = await setup({}, {
        currentStep: scenario === "later-step" ? "pr" : "push",
        verificationEvidenceIds: ["evidence_1", "review_1"],
      });
      await store.write("effects", `${goal.id}-push`, {
        schemaVersion: 1, id: `${goal.id}-push`, goalId: goal.id, kind: "push",
        status: scenario === "pending" || scenario === "unknown" ? scenario : "failed",
        branch: scenario === "wrong-branch" ? "goal/other" : `goal/${goal.id}`,
        sha: scenario === "wrong-head" ? run.baseSha : run.headSha,
        ...(scenario === "unreconciled" ? {} : { reconciliation: { result: "verified-absent" } }),
      });
      if (scenario === "later-effect") {
        await store.write("effects", `${goal.id}-pr`, {
          schemaVersion: 1, id: `${goal.id}-pr`, goalId: goal.id,
          kind: "pr", status: "confirmed", sha: run.headSha, prNumber: 42,
        });
      }
      const binding = { schemaVersion: 1, goalId: goal.id, runId: run.id, status: "passed", observedSha: run.headSha, required: true };
      await store.write("evidence", "evidence_1", {
        ...binding, id: "evidence_1", criterionId: "ac_export", kind: "command", label: "verification",
      });
      if (scenario !== "missing-review") {
        await store.write("evidence", "review_1", { ...binding, id: "review_1", kind: "review", label: "Independent review" });
      }

      const requested = service.request({
        workspaceId: scope, goalId: goal.id, action: "retry-delivery", requestId: `delivery_${scenario}`, sourceRunId: run.id,
      });
      if (scenario === "push") {
        await expect(requested).resolves.toMatchObject({ status: "pr-open", recoveryRequest: { action: "retry-delivery" } });
      } else {
        const code = scenario === "pending" || scenario === "unknown" ? "EFFECT_UNKNOWN" : "INVALID_TRANSITION";
        await expect(requested).rejects.toMatchObject({ code });
      }
    },
  );

  it.each(["approved", "ready"] as const)("returns a paused pre-execution %s goal to its original queue", async (resumeStatus) => {
    const queued = await setup({ status: "paused", resumeStatus });
    await queued.store.delete("runs", queued.run.id);
    const continued = await queued.service.request({
      workspaceId: scope, goalId: queued.goal.id, action: "continue", requestId: `queue_${resumeStatus}`,
    });
    expect(continued.status).toBe(resumeStatus);
    expect(continued.recoveryRequest?.action).toBe("continue");
    expect(continued.recoveryRequest).not.toHaveProperty("sourceRunId");
    expect(continued.recoveryRequest?.targetRunId).toMatch(/^queue_/);
  });

  it("rejects hidden goals, wrong owners, stale sources, spec drift, and unknown external effects", async () => {
    const hidden = await setup({ archivedAt: now });
    await expect(hidden.service.request({
      workspaceId: scope, goalId: hidden.goal.id, action: "retry-implementation", requestId: "hidden_1", sourceRunId: hidden.run.id,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const owned = await setup();
    await expect(owned.service.request({
      workspaceId: "project:v1:proj_b", goalId: owned.goal.id, action: "retry-implementation", requestId: "owner_1",
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owned.service.request({
      workspaceId: scope, goalId: owned.goal.id, action: "retry-implementation", requestId: "source_1", sourceRunId: "run_stale",
    })).rejects.toMatchObject({ code: "GOAL_CHANGED" });

    const drift = await setup({}, { specHash: "old_spec_hash" });
    await expect(drift.service.request({
      workspaceId: scope, goalId: drift.goal.id, action: "retry-implementation", requestId: "drift_1", sourceRunId: drift.run.id,
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

    const unknownEffect = await setup();
    await unknownEffect.store.write("effects", "goal_recover-push", {
      schemaVersion: 1, id: "goal_recover-push", goalId: unknownEffect.goal.id, kind: "push", status: "unknown",
    });
    await expect(unknownEffect.service.request({
      workspaceId: scope, goalId: unknownEffect.goal.id, action: "retry-implementation", requestId: "effect_1", sourceRunId: unknownEffect.run.id,
    })).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
  });

  it("does not admit a new request while the previous target is still unfinished", async () => {
    const { store, goal, run, service } = await setup({ status: "canceled" });
    const first = await service.request({
      workspaceId: scope, goalId: goal.id, action: "retry-implementation", requestId: "retry_first", sourceRunId: run.id,
    });
    const target = WorkflowRunSchema.parse({
      ...run,
      id: first.recoveryRequest!.targetRunId,
      attempt: 2,
      status: "running",
      finishedAt: undefined,
      retryOfRunId: run.id,
      recoveryAction: "retry-implementation",
    });
    await store.write("runs", target.id, target);
    await expect(service.request({
      workspaceId: scope, goalId: goal.id, action: "retry-implementation", requestId: "retry_second", sourceRunId: run.id,
    })).rejects.toMatchObject({ code: "GOAL_CHANGED" });
  });
});
