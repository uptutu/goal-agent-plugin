import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AcceptanceCriterionSchema, GoalRecordSchema, GoalSpecSchema, WorkflowRunSchema, type AcceptanceCriterion, type Effect, type GoalRecord, type WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import { evaluateMerge } from "../security/policy";
import { StateStore } from "../state/store";
import { GitHubDelivery } from "../delivery";
import { reconcileGoalEffects, recoverState } from "../recovery";
import { WorkflowPipeline } from "./pipeline";
import { DomainError } from "../errors";
import { GoalRecoveryService } from "../goals/recovery";
import { EXECUTION_CHECKPOINT_COLLECTION } from "./checkpoint";
import { Scheduler } from "../scheduler";
import { workspaceStateKey } from "../workspaces/key";

const SCOPE_A = projectScope("proj_a");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const behavioralCheck = AcceptanceCriterionSchema.parse({
  id: "regression", description: "The regression is fixed", kind: "red", command: ["npm", "test"],
  baselineExpectedExitCode: 1, baselineExpectedOutput: "Regression assertion failed",
});

vi.mock("../security/policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../security/policy")>();
  return { ...actual, evaluateMerge: vi.fn(actual.evaluateMerge) };
});

let store: StateStore;
const now = () => "2026-12-01T01:00:00.000Z";
beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "pipeline-")));
  vi.clearAllMocks();
});

const workspaceA: ProjectConfig = ProjectConfigSchema.parse({
  schemaVersion: 3, scope: SCOPE_A, projectId: "paseo_a", repoPath: "/repo-a", baseBranch: "main",
  automationMode: "propose", boundAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T00:00:00.000Z",
});

/** A Project whose veto window is over, so the delivery reaches the CI gate. */
const workspaceOpen: ProjectConfig = ProjectConfigSchema.parse({ ...workspaceA, vetoWindowMinutes: 0, automationMode: "auto-low-risk" });

async function seed(status = "approved", acceptance: AcceptanceCriterion[] = [], kind: GoalRecord["kind"] = "product"): Promise<GoalRecord> {
  const goal = GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_1", workspaceId: SCOPE_A, kind, status, rawInput: "x", specRevision: 1, createdAt: now(), acceptance });
  await store.write("goals", goal.id, goal);
  return goal;
}

function fixtures() {
  const evidence = [{ schemaVersion: 1 as const, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review" as const, label: "review", status: "passed" as const, required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" }];
  const executor = {
    startRun: vi.fn().mockImplementation(async (workspace: ProjectConfig, _goal: unknown, run: WorkflowRun) => { run.ownerWorkspaceId = workspace.scope; run.worktreePath = "/tmp/worktree"; run.baseSha = HEAD; return { status: "idle", workspaceId: "ws", agentId: "agent", lastMessage: "done" }; }),
    retryImplementation: vi.fn().mockResolvedValue({ status: "error", workspaceId: "ws", agentId: "agent", error: "not configured" }),
    resumeRun: vi.fn().mockResolvedValue({ status: "error", workspaceId: "ws", agentId: "agent", error: "not configured" }),
  };
  const verifier = { verify: vi.fn().mockResolvedValue(evidence) };
  const git = {
    headSha: vi.fn().mockResolvedValue(HEAD),
    hasTrackedChanges: vi.fn().mockResolvedValue(false),
    changedPaths: vi.fn().mockResolvedValue(["src/export.ts"]),
    diffPaths: vi.fn().mockResolvedValue(["src/export.ts"]),
    prepareBranch: vi.fn().mockResolvedValue({ branch: "goal/goal_1", headSha: HEAD, changedPaths: ["src/export.ts"] }),
    push: vi.fn().mockResolvedValue({ headSha: HEAD }),
    remoteHead: vi.fn().mockResolvedValue(HEAD),
  };
  const github = {
    preflight: vi.fn().mockResolvedValue(undefined),
    bindRepository: vi.fn(async (expected?: string, _cwd?: string) => expected),
    gitRemote: vi.fn().mockResolvedValue(undefined),
    createPr: vi.fn().mockResolvedValue({ number: 1, url: "https://example.test/pull/1", headSha: HEAD }),
    findPr: vi.fn().mockResolvedValue([]),
    inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "OPEN", headSha: HEAD }),
    waitForChecks: vi.fn().mockResolvedValue({ outcome: "passed", passed: true, checks: [] }),
    canAutomaticallyMerge: vi.fn().mockResolvedValue(true),
    merge: vi.fn().mockResolvedValue({ mergedSha: BASE, mergedAt: now() }),
  };
  return { evidence, executor, verifier, git, github };
}

function pipeline(f: ReturnType<typeof fixtures>, reviewer?: () => Promise<string>, requireActiveProject?: (scope: string) => Promise<ProjectConfig>) {
  return new WorkflowPipeline({ store, executor: f.executor as never, verifier: f.verifier as never, git: f.git as never, github: f.github as never, now, reviewer, requireActiveProject });
}

describe("WorkflowPipeline workspace binding", () => {
  it("does not create a run for an archived or trashed Goal", async () => {
    const f = fixtures();
    const goal = await seed();
    await store.write("goals", goal.id, { ...goal, archivedAt: now() });
    expect(await pipeline(f).run(workspaceA, goal)).toEqual({ status: "hidden", runId: "" });
    expect(f.executor.startRun).not.toHaveBeenCalled();
    expect(await store.list("runs")).toEqual([]);
  });
  it("binds new runs to the owning workspace", async () => {
    const f = fixtures();
    const goal = await seed();
    const result = await pipeline(f).run(workspaceA, goal);
    expect(f.executor.startRun).toHaveBeenCalledWith(workspaceA, expect.objectContaining({ id: goal.id }), expect.anything());
    const stored = await store.read<WorkflowRun>("runs", result.runId);
    expect(stored?.ownerWorkspaceId).toBe(SCOPE_A);
  });
  it("keeps verification and merge gates bound to the same config", async () => {
    const f = fixtures();
    const goal = await seed();
    const result = await pipeline(f, async () => "PASS").run(workspaceA, goal);
    expect(evaluateMerge).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceA }));
    expect(f.github.createPr).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceA }));
    expect(result.status).toBe("awaiting-human");
  });
});

describe("WorkflowPipeline gates", () => {
  it("blocks a Goal whose project workflow is not ready instead of retrying forever", async () => {
    const f = fixtures();
    f.executor.startRun.mockRejectedValue(new DomainError("WORKFLOW_NOT_READY", "Initialize the project workflow before implementation: AGENTS.md."));
    const goal = await seed();
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "blocked" });
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "blocked", blockedReason: expect.stringContaining("AGENTS.md") });
    expect(f.verifier.verify).not.toHaveBeenCalled();
    expect(f.github.createPr).not.toHaveBeenCalled();
    const run = (await store.list<WorkflowRun>("runs"))[0];
    expect(run).toMatchObject({ status: "blocked", currentStep: "planning", stopReason: expect.stringContaining("AGENTS.md"), finishedAt: now() });
  });
  it("retries the actual workflow-not-ready run through the recovery service", async () => {
    const f = fixtures();
    f.executor.startRun.mockRejectedValue(new DomainError("WORKFLOW_NOT_READY", "Initialize the project workflow before implementation: AGENTS.md."));
    const confirmedSpec = GoalSpecSchema.parse({
      title: "Export", problem: "No export", desiredOutcome: "CSV export", nonGoals: [], users: [],
      constraints: [], acceptanceCriteria: [{ id: "export", description: "Export works", kind: "objective_gate" }],
      allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
    });
    const goal = await seed();
    const confirmedGoal = GoalRecordSchema.parse({
      ...goal, spec: confirmedSpec, specHash: "spec_hash_1", status: "approved",
    });
    await store.write("goals", goal.id, confirmedGoal);
    const workflow = pipeline(f);

    const first = await workflow.run(workspaceA, confirmedGoal);
    const source = await store.read<WorkflowRun>("runs", first.runId);
    expect(source).toMatchObject({ status: "blocked", specHash: "spec_hash_1", ownerWorkspaceId: SCOPE_A });

    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation", requestId: "workflow_ready_retry", sourceRunId: first.runId,
    });
    const retryCalls: unknown[][] = [];
    const retryExecutor = {
      marker: "retry executor receiver",
      retryImplementation: async function (
        this: { marker: string },
        _workspace: ProjectConfig,
        _goal: GoalRecord,
        _source: WorkflowRun,
        target: WorkflowRun,
        _failureContext: string,
        _sourceLineage?: WorkflowRun[],
      ) {
        if (this.marker !== "retry executor receiver") throw new Error("retry executor lost its method receiver");
        retryCalls.push([_workspace, _goal, _source, target, _failureContext, _sourceLineage]);
        target.workspaceId = "execution_ws";
        target.worktreePath = "/repo/.worktrees/goal_1";
        target.agentIds = ["retry-agent"];
        return { status: "error" as const, workspaceId: "execution_ws", agentId: "retry-agent", error: "test retry stopped" };
      },
    };
    Object.assign(f.executor, retryExecutor);

    const retried = await workflow.recoverRequested(workspaceA, requested);

    expect(retried.status).toBe("error");
    expect(retryCalls).toHaveLength(1);
    expect(retryCalls[0][3]).toMatchObject({
      retryOfRunId: first.runId,
      specHash: "spec_hash_1",
      ownerWorkspaceId: SCOPE_A,
    });
  });
  it("records a planning or execution exception before rethrowing it", async () => {
    const f = fixtures();
    f.executor.startRun.mockRejectedValue(new Error("planner unavailable"));
    const goal = await seed();
    await expect(pipeline(f).run(workspaceA, goal)).rejects.toThrow("planner unavailable");
    const runs = await store.list<WorkflowRun>("runs");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ goalId: goal.id, status: "failed", currentStep: "planning", stopReason: "planner unavailable", finishedAt: now() });
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "failed", blockedReason: "planner unavailable" });
  });
  it.each(["paused", "canceled"] as const)("does not materialize a queued retry after a later %s", async status => {
    const f = fixtures();
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_recovery" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_recovery", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: [], plan: [],
    });
    await store.write("runs", source.id, source);
    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: `queued_${status}`, sourceRunId: source.id,
    });
    await store.write("goals", goal.id, { ...requested, status });

    const result = await pipeline(f).recoverRequested(workspaceA, requested);

    expect(result).toMatchObject({ status: "stopped" });
    expect(await store.list<WorkflowRun>("runs")).toHaveLength(1);
  });
  it("refuses a retry while the source Agent launch outcome is unresolved", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_launch" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_launch", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: [],
    });
    await store.write("runs", source.id, source);
    await store.write(EXECUTION_CHECKPOINT_COLLECTION, source.id, {
      schemaVersion: 1, runId: source.id, goalId: goal.id, stage: "implementing",
      pendingAgentLaunch: "implementation", updatedAt: now(),
    });
    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "unresolved_launch", sourceRunId: source.id,
    });

    await expect(pipeline(fixtures()).recoverRequested(workspaceA, requested))
      .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    expect(await store.read("runs", requested.recoveryRequest!.targetRunId)).toBeNull();
  });
  it("retries the same request after the executor could not yet confirm a known pending Agent stopped", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_known_pending" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_known_pending", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: [],
    });
    await store.write("runs", source.id, source);
    await store.write(EXECUTION_CHECKPOINT_COLLECTION, source.id, {
      schemaVersion: 1, runId: source.id, goalId: goal.id, ownerWorkspaceId: SCOPE_A,
      executionWorkspaceId: source.workspaceId, worktreePath: source.worktreePath, stage: "implementing",
      implementationAgentId: "known_agent", pendingAgentLaunch: "implementation",
      pendingAgentLaunchReason: "agent:known_agent; archive request failed",
      updatedAt: now(),
    });
    const requested = await new GoalRecoveryService({ store, now }).request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "known_pending_retry", sourceRunId: source.id,
    });
    const f = fixtures();
    const workflow = pipeline(f);
    f.executor.retryImplementation.mockRejectedValueOnce(new DomainError(
      "EFFECT_UNKNOWN",
      "Source agent known_agent may still be writing; wait for it to stop before retrying",
    ));

    await expect(workflow.recoverRequested(workspaceA, requested))
      .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    const unresolvedTarget = await store.read<WorkflowRun>("runs", requested.recoveryRequest!.targetRunId);
    expect(unresolvedTarget).toMatchObject({ status: "unknown", currentStep: "launching-implementation" });
    expect(unresolvedTarget).not.toHaveProperty("finishedAt");

    await workflow.recoverRequested(workspaceA, requested);

    expect(f.executor.retryImplementation).toHaveBeenCalledTimes(2);
    expect(f.executor.retryImplementation.mock.calls[0][2]).toMatchObject({ id: source.id });
    expect(f.executor.retryImplementation.mock.calls[0][5]).toEqual([source]);
  });
  it("rechecks a live source Agent on the same request while no target create intent exists", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_live_source_retry" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_live_agent", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: ["old_live_agent"],
    });
    await store.write("runs", source.id, source);
    const requested = await new GoalRecoveryService({ store, now }).request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "live_source_same_request", sourceRunId: source.id,
    });
    const f = fixtures();
    const workflow = pipeline(f);
    f.executor.retryImplementation.mockRejectedValueOnce(new DomainError(
      "EFFECT_UNKNOWN",
      "Source agent old_live_agent may still be writing; wait for it to stop before retrying",
    ));

    await expect(workflow.recoverRequested(workspaceA, requested))
      .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    const target = await store.read<WorkflowRun>("runs", requested.recoveryRequest!.targetRunId);
    expect(target).toMatchObject({ status: "unknown", currentStep: "launching-implementation" });
    expect(await store.read(EXECUTION_CHECKPOINT_COLLECTION, target!.id)).toBeNull();

    await workflow.recoverRequested(workspaceA, requested);

    expect(f.executor.retryImplementation).toHaveBeenCalledTimes(2);
  });
  it("keeps blocking a materialized launch with no handle and a durable create intent", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_unknown_create" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_unknown_create", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: ["old_agent"],
    });
    await store.write("runs", source.id, source);
    const requested = await new GoalRecoveryService({ store, now }).request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "unknown_create_guard", sourceRunId: source.id,
    });
    const targetId = requested.recoveryRequest!.targetRunId;
    await store.write("runs", targetId, WorkflowRunSchema.parse({
      ...source, id: targetId, attempt: 2, status: "unknown", currentStep: "launching-implementation",
      finishedAt: undefined, agentIds: [], retryOfRunId: source.id, recoveryAction: "retry-implementation",
    }));
    await store.write(EXECUTION_CHECKPOINT_COLLECTION, targetId, {
      schemaVersion: 1, runId: targetId, goalId: goal.id, ownerWorkspaceId: SCOPE_A,
      pendingAgentLaunch: "implementation", stage: "implementing", updatedAt: now(),
    });
    const f = fixtures();

    await expect(pipeline(f).recoverRequested(workspaceA, requested))
      .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });

    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
  });
  it.each(["retry-verification", "retry-delivery"] as const)(
    "blocks a direct %s recovery while the canceled source session is unconfirmed",
    async action => {
      const original = await seed();
      const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_unknown_stop" });
      await store.write("goals", goal.id, goal);
      const source = WorkflowRunSchema.parse({
        schemaVersion: 1, id: "source_unknown_stop", goalId: goal.id, attempt: 1, status: "canceled",
        currentStep: action === "retry-verification" ? "verify" : "checks", startedAt: now(),
        stopReason: "Late Agent stop could not be confirmed", specHash: goal.specHash,
        baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
        ownerWorkspaceId: SCOPE_A, agentIds: ["late-agent"], plan: [],
      });
      await store.write("runs", source.id, source);
      const implementationRequest = await new GoalRecoveryService({ store, now }).request({
        workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
        requestId: `unknown_stop_${action}`, sourceRunId: source.id,
      });
      const bypassedRequest = GoalRecordSchema.parse({
        ...implementationRequest,
        recoveryRequest: { ...implementationRequest.recoveryRequest!, action },
      });
      await store.write("goals", goal.id, bypassedRequest);
      const f = fixtures();
      const workflow = pipeline(f);

      await expect(workflow.recoverRequested(workspaceA, bypassedRequest))
        .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });

      expect(await store.read("runs", bypassedRequest.recoveryRequest!.targetRunId)).toBeNull();
      expect(f.executor.retryImplementation).not.toHaveBeenCalled();
      expect(f.verifier.verify).not.toHaveBeenCalled();
      expect(f.github.createPr).not.toHaveBeenCalled();
    },
  );
  it("passes the complete validated retry ancestry to the executor", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_lineage" });
    await store.write("goals", goal.id, goal);
    const ancestor = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "ancestor_lineage", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      ownerWorkspaceId: SCOPE_A, workspaceId: "execution", worktreePath: "/repo/worktree",
      baseSha: BASE, headSha: HEAD, agentIds: [], plan: [],
    });
    const source = WorkflowRunSchema.parse({
      ...ancestor, id: "source_lineage", attempt: 2, retryOfRunId: ancestor.id,
    });
    await store.write("runs", ancestor.id, ancestor);
    await store.write("runs", source.id, source);
    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "lineage_retry", sourceRunId: source.id,
    });
    const f = fixtures();

    await pipeline(f).recoverRequested(workspaceA, requested);

    expect(f.executor.retryImplementation).toHaveBeenCalledOnce();
    expect(f.executor.retryImplementation.mock.calls[0][5]).toEqual([source, ancestor]);
  });
  it("rejects a cyclic retry lineage before dispatching the executor", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_cycle" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "cycle_source", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      ownerWorkspaceId: SCOPE_A, workspaceId: "execution", worktreePath: "/repo/worktree",
      baseSha: BASE, headSha: HEAD, agentIds: [], retryOfRunId: "cycle_source",
    });
    await store.write("runs", source.id, source);
    const requested = await new GoalRecoveryService({ store, now }).request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "cycle_retry", sourceRunId: source.id,
    });
    const f = fixtures();

    await expect(pipeline(f).recoverRequested(workspaceA, requested))
      .rejects.toMatchObject({ code: "GOAL_CHANGED" });
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
  });
  it("resumes a materialized retry from its own verification HEAD after a crash", async () => {
    const f = fixtures();
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_target" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_target", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: [], plan: [],
    });
    await store.write("runs", source.id, source);
    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "materialized_verify", sourceRunId: source.id,
    });
    const target = WorkflowRunSchema.parse({
      ...source, id: requested.recoveryRequest!.targetRunId, attempt: 2, status: "verifying",
      currentStep: "verify", finishedAt: undefined, headSha: "c".repeat(40),
      retryOfRunId: source.id, recoveryAction: "retry-implementation",
    });
    await store.write("runs", target.id, target);
    const workflow = pipeline(f);
    const resumeVerification = vi.spyOn(workflow, "resumeVerification").mockResolvedValue({
      status: "checks-pending", runId: target.id,
    });

    await workflow.recoverRequested(workspaceA, requested);

    expect(resumeVerification).toHaveBeenCalledOnce();
  });
  it("accepts a first retry's own checkpointed worktree and baseline after a crash", async () => {
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "failed", specHash: "spec_first_tree" });
    await store.write("goals", goal.id, goal);
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_first_tree", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "implement", startedAt: now(), finishedAt: now(), specHash: goal.specHash,
      ownerWorkspaceId: SCOPE_A, agentIds: [], plan: [],
    });
    await store.write("runs", source.id, source);
    const requested = await new GoalRecoveryService({ store, now }).request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-implementation",
      requestId: "first_tree_retry", sourceRunId: source.id,
    });
    const targetId = requested.recoveryRequest!.targetRunId;
    const target = WorkflowRunSchema.parse({
      ...source, id: targetId, attempt: 2, status: "verifying", currentStep: "verify",
      finishedAt: undefined, baseSha: BASE, headSha: HEAD,
      workspaceId: "new_execution", worktreePath: "/repo/new-worktree",
      retryOfRunId: source.id, recoveryAction: "retry-implementation",
    });
    await store.write("runs", target.id, target);
    await store.write(EXECUTION_CHECKPOINT_COLLECTION, target.id, {
      schemaVersion: 1, runId: target.id, goalId: goal.id, ownerWorkspaceId: SCOPE_A,
      executionWorkspaceId: target.workspaceId, worktreePath: target.worktreePath,
      stage: "implemented", updatedAt: now(),
    });
    const workflow = pipeline(fixtures());
    const resumeVerification = vi.spyOn(workflow, "resumeVerification").mockResolvedValue({
      status: "checks-pending", runId: target.id,
    });

    await workflow.recoverRequested(workspaceA, requested);

    expect(resumeVerification).toHaveBeenCalledOnce();
  });
  it("continues a run interrupted during review by repeating verification and review", async () => {
    const f = fixtures();
    const original = await seed();
    const goal = GoalRecordSchema.parse({ ...original, status: "paused", resumeStatus: "reviewing", specHash: "spec_review" });
    await store.write("goals", goal.id, goal);
    const run = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "review_continue", goalId: goal.id, attempt: 1, status: "paused",
      currentStep: "review", startedAt: now(), specHash: goal.specHash,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      ownerWorkspaceId: SCOPE_A, agentIds: [], plan: [],
    });
    await store.write("runs", run.id, run);
    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "continue", requestId: "review_continue", sourceRunId: run.id,
    });
    const workflow = pipeline(f);
    const resumeVerification = vi.spyOn(workflow, "resumeVerification").mockResolvedValue({
      status: "checks-pending", runId: run.id,
    });

    await workflow.recoverRequested(workspaceA, requested);

    expect(resumeVerification).toHaveBeenCalledOnce();
    expect(f.verifier.verify).not.toHaveBeenCalled();
  });
  it("records a stop requested while an Agent is returning without overwriting the stop", async () => {
    const f = fixtures();
    const goal = await seed();
    f.executor.startRun.mockImplementationOnce(async () => {
      const current = await store.read<GoalRecord>("goals", goal.id);
      await store.write("goals", goal.id, { ...current!, status: "canceled" });
      return { status: "idle", workspaceId: "ws", agentId: "agent", lastMessage: "late result" };
    });
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "stopped" });
    const run = (await store.list<WorkflowRun>("runs"))[0];
    expect(run).toMatchObject({ status: "canceled", stopReason: "Goal canceled", finishedAt: now() });
    expect(f.verifier.verify).not.toHaveBeenCalled();
    expect(f.git.push).not.toHaveBeenCalled();
  });
  it("keeps an unconfirmed Agent stop diagnostic and handle without marking cancellation complete", async () => {
    const f = fixtures();
    const goal = await seed();
    f.executor.startRun.mockImplementationOnce(async () => {
      const current = await store.read<GoalRecord>("goals", goal.id);
      await store.write("goals", goal.id, { ...current!, status: "canceled" });
      throw new DomainError("EFFECT_UNKNOWN", "Late Agent late_agent could not be confirmed stopped (stop network unavailable)");
    });

    const result = await pipeline(f).run(workspaceA, goal);
    expect(result).toMatchObject({ status: "stopped" });

    expect(await store.read<WorkflowRun>("runs", result.runId)).toMatchObject({
      status: "canceled",
      stopReason: expect.stringContaining("stop network unavailable"),
      agentIds: ["late_agent"],
    });
    expect(await store.read("runs", result.runId)).not.toHaveProperty("finishedAt");
  });
  it("keeps a paused attempt open for same-run continuation", async () => {
    const f = fixtures();
    const goal = await seed();
    f.executor.startRun.mockImplementationOnce(async () => {
      const current = await store.read<GoalRecord>("goals", goal.id);
      await store.write("goals", goal.id, { ...current!, status: "paused", pausedAt: now() });
      throw new DomainError("INVALID_TRANSITION", "Goal paused");
    });
    const result = await pipeline(f).run(workspaceA, goal);
    expect(result.status).toBe("stopped");
    const run = (await store.list<WorkflowRun>("runs"))[0];
    expect(run).toMatchObject({ status: "paused", stopReason: "Goal paused" });
    expect(run).not.toHaveProperty("finishedAt");
  });
  it("blocks a legacy PR whose reviewed baseline is unknown", async () => {
    const f = fixtures();
    const goal = await seed("pr-open");
    await store.write("runs", "run_1", { id: "run_1", goalId: goal.id, attempt: 1, headSha: HEAD, worktreePath: "/tmp/worktree" });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "blocked" });
    expect(f.git.diffPaths).not.toHaveBeenCalled();
    expect(f.github.merge).not.toHaveBeenCalled();
  });
  it("does not poll checks or merge when the local PR worktree HEAD changed", async () => {
    const f = fixtures();
    const goal = await seed("pr-open");
    const run = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "run_1", goalId: goal.id, attempt: 1, status: "pr-open",
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [],
      startedAt: now(), currentStep: "checks",
    });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { ...f.evidence[0], runId: run.id });
    await store.write("effects", `${goal.id}-push`, {
      schemaVersion: 1, id: `${goal.id}-push`, goalId: goal.id, kind: "push", status: "confirmed", sha: HEAD,
    });
    await store.write("effects", `${goal.id}-pr`, {
      schemaVersion: 1, id: `${goal.id}-pr`, goalId: goal.id, kind: "pr", status: "confirmed", sha: HEAD, prNumber: 1,
    });
    f.git.headSha.mockResolvedValue("c".repeat(40));

    await expect(pipeline(f).resumePr(workspaceOpen, goal)).rejects.toMatchObject({ code: "HEAD_CHANGED" });

    expect(f.github.waitForChecks).not.toHaveBeenCalled();
    expect(f.github.merge).not.toHaveBeenCalled();
  });
  it.each(["missing", "stale", "different-criterion"])("blocks a resumed delivery with %s criterion evidence", async mode => {
    const f = fixtures();
    const required = AcceptanceCriterionSchema.parse({ id: "unit", description: "Unit tests pass", kind: "objective_gate" });
    const goal = await seed("pr-open", [required]);
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: goal.id, attempt: 1, status: "pr-open", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", f.evidence[0]);
    if (mode !== "missing") await store.write("evidence", "unit", { ...f.evidence[0], id: "unit", kind: "command", criterionId: mode === "stale" ? required.id : "previous", observedSha: mode === "stale" ? "b".repeat(40) : HEAD });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "blocked" });
    expect(f.github.merge).not.toHaveBeenCalled();
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("does not create a PR when required evidence fails", async () => {
    const f = fixtures();
    f.verifier.verify.mockResolvedValue([{ ...f.evidence[0], status: "not_run" }]);
    const goal = await seed();
    const result = await pipeline(f).run(workspaceA, goal);
    expect(result.status).toBe("verification-failed");
    expect(f.github.createPr).not.toHaveBeenCalled();
    const run = await store.read<WorkflowRun>("runs", result.runId);
    expect(run).toMatchObject({ status: "failed", currentStep: "verify", stopReason: "Required verification failed or was not run", finishedAt: now() });
  });
  it("blocks stale remote heads after review", async () => {
    const f = fixtures();
    f.git.push.mockResolvedValue({ headSha: "b".repeat(40) });
    const goal = await seed();
    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow(/head changed/i);
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("blocks on permission and never creates a PR", async () => {
    const f = fixtures();
    f.executor.startRun.mockResolvedValue({ status: "permission", workspaceId: "ws", agentId: "agent", pendingPermissions: [] });
    const goal = await seed();
    const result = await pipeline(f).run(workspaceA, goal);
    expect(result.status).toBe("permission");
    expect(f.github.createPr).not.toHaveBeenCalled();
    expect(await store.read<WorkflowRun>("runs", result.runId)).toMatchObject({
      status: "blocked", stopReason: "Agent permission request requires a person",
    });
    expect(await store.read<WorkflowRun>("runs", result.runId)).not.toHaveProperty("finishedAt");
  });
  it("pushes the reviewed commit and records it on the pending push", async () => {
    const f = fixtures();
    const writes = vi.spyOn(store, "write");
    const goal = await seed();
    await pipeline(f, async () => "PASS").run(workspaceA, goal);
    expect(f.git.push).toHaveBeenCalledWith(expect.objectContaining({ sha: HEAD }));
    expect(f.git.push.mock.calls[0][0]).not.toHaveProperty("createOnly");
    expect(f.github.preflight).toHaveBeenCalledWith(workspaceA, "/tmp/worktree");
    expect(f.github.preflight.mock.invocationCallOrder[0]).toBeLessThan(f.git.push.mock.invocationCallOrder[0]);
    const pending = writes.mock.calls.find(([collection, id, value]) => collection === "effects" && id === "goal_1-push" && (value as Effect).status === "pending");
    expect(pending?.[2]).toMatchObject({ branch: "goal/goal_1", sha: HEAD });
  });

  it("records no push intent when first-push preflight fails", async () => {
    const f = fixtures();
    const goal = await seed();
    f.github.preflight.mockRejectedValue(new DomainError("EFFECT_UNKNOWN", "PR routing unavailable"));

    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow("PR routing unavailable");

    expect(f.git.push).not.toHaveBeenCalled();
    expect(await store.list("effects")).toEqual([]);
  });

  it("blocks the normal push when the project pauses during preflight", async () => {
    const f = fixtures();
    const goal = await seed();
    let current = workspaceA;
    f.github.preflight.mockImplementationOnce(async () => { current = { ...workspaceA, paused: true }; });
    const requireActiveProject = vi.fn(async () => current);

    await expect(pipeline(f, async () => "PASS", requireActiveProject).run(workspaceA, goal))
      .rejects.toMatchObject({ code: "INVALID_TRANSITION" });

    expect(requireActiveProject).toHaveBeenCalledWith(SCOPE_A);
    expect(f.git.push).not.toHaveBeenCalled();
  });
});

describe("Automatic Goal repair", () => {
  const criterion = AcceptanceCriterionSchema.parse({
    id: "tests", description: "Unit tests", kind: "objective_gate", command: ["npm", "test"],
  });

  async function exercise(failureOutput: string, repairPasses: boolean, workspace = workspaceOpen) {
    const f = fixtures();
    const seedGoal = await seed();
    const goal = GoalRecordSchema.parse({
      ...seedGoal, specHash: "confirmed",
      spec: GoalSpecSchema.parse({
        title: "Fix export", problem: "Export fails", desiredOutcome: "Export succeeds",
        nonGoals: [], users: [], constraints: [], acceptanceCriteria: [criterion],
        allowedPaths: ["src/**"], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
      }),
    });
    await store.write("goals", goal.id, goal);
    await store.write("project-configs", workspaceStateKey(workspace.scope), workspace);
    f.executor.startRun.mockImplementationOnce(async (_workspace, _goal, run: WorkflowRun) => {
      Object.assign(run, { workspaceId: "execution", worktreePath: "/tmp/worktree", baseSha: BASE, baseBranch: "main" });
      return { status: "idle", workspaceId: "execution", agentId: "original", lastMessage: "Original change" };
    });
    f.verifier.verify.mockImplementation(async ({ run }: { run: WorkflowRun }) => {
      const passed = run.automaticRepair && repairPasses;
      return [{
        ...f.evidence[0], id: `${run.id}-tests`, runId: run.id, observedSha: run.headSha,
        kind: "command", command: criterion.command, criterionId: criterion.id, label: criterion.description,
        status: passed ? "passed" : "failed", exitCode: passed ? 0 : 1, summary: passed ? "Tests passed" : failureOutput,
        reason: passed ? undefined : "Command exited with 1, expected 0",
      }];
    });
    f.executor.retryImplementation.mockResolvedValue({
      status: "idle", workspaceId: "execution", agentId: "repair", lastMessage: "Reproduced the failure and fixed the export path",
    });
    const reviewer = vi.fn(async () => "PASS");
    const workflow = pipeline(f, reviewer);
    const run = async (_scope: string, dispatched: GoalRecord) => {
      if (dispatched.recoveryRequest) await workflow.recoverRequested(workspace, dispatched);
      else await workflow.run(workspace, dispatched);
    };
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    await scheduler.stop();
    const [original] = await store.list<WorkflowRun>("runs");
    expect(original).toMatchObject({
      status: "failed",
      failureDiagnosis: { evidenceIds: [`${original.id}-tests`] },
    });
    expect(f.git.push).not.toHaveBeenCalled();
    return { f, goal, original, reviewer, run };
  }

  it.each([true, false])("dispatches one durable retry and re-verifies it (repair passes: %s)", async repairPasses => {
    const { f, goal, original, reviewer, run } = await exercise("AssertionError: wrong export path", repairPasses);
    expect(original.failureDiagnosis).toMatchObject({ nextAction: "retry-implementation", repairCandidate: true });

    const restarted = new Scheduler({ store, now, services: { run } });
    for (let tick = 0; tick < 4; tick++) {
      await restarted.tick();
      await restarted.stop();
    }

    expect(f.executor.retryImplementation).toHaveBeenCalledTimes(1);
    expect(f.executor.retryImplementation.mock.calls[0][4]).toContain("AssertionError: wrong export path");
    expect(f.verifier.verify).toHaveBeenCalledTimes(2);
    const repaired = (await store.list<WorkflowRun>("runs")).find(run => run.retryOfRunId === original.id);
    expect(repaired).toMatchObject({
      automaticRepair: true, worktreePath: original.worktreePath, repairSummary: expect.stringContaining("Reproduced"),
    });
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: repairPasses ? "merged" : "failed" });
    expect(reviewer).toHaveBeenCalledTimes(repairPasses ? 1 : 0);
    expect(f.git.push).toHaveBeenCalledTimes(repairPasses ? 1 : 0);
  });

  it.each([
    ["Error: ENOSPC while running tests\nAssertionError: output truncated", workspaceOpen],
    ["FAIL src/export.test.ts\nError: Missing required environment variable DATABASE_URL", workspaceOpen],
    ["AssertionError: wrong export path", workspaceA],
  ])("leaves the attempt failed when the failure or project mode requires manual recovery", async (output, workspace) => {
    const { f, goal, original, run } = await exercise(output, true, workspace);
    expect(original.failureDiagnosis).toMatchObject({ nextAction: "retry-verification" });
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    await scheduler.stop();
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "failed" });
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
  });

  it("never queues repair if a push effect appeared before recovery", async () => {
    const { f, goal, original, run } = await exercise("AssertionError: wrong export path", true);
    await store.write("effects", `${goal.id}-push`, { kind: "push", goalId: goal.id, runId: original.id, status: "unknown" });
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    await scheduler.stop();
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "failed" });
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
  });

  it("leaves manual recovery available when the worktree changes after repair is queued", async () => {
    const { f, goal, run } = await exercise("AssertionError: wrong export path", true);
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    const pending = await store.read<GoalRecord>("goals", goal.id);
    expect(pending?.recoveryRequest).toMatchObject({ automaticRepair: true });

    f.git.hasTrackedChanges.mockResolvedValue(true);
    await scheduler.tick();
    await scheduler.stop();
    const stopped = await store.read<WorkflowRun>("runs", pending!.recoveryRequest!.targetRunId);
    expect(stopped).toMatchObject({ status: "failed", automaticRepair: true, finishedAt: now() });
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
    expect(f.git.push).not.toHaveBeenCalled();
    const recovery = new GoalRecoveryService({ store, now });
    await expect(recovery.request({
      goalId: goal.id, workspaceId: workspaceOpen.scope, requestId: "manual_repair",
      action: "retry-implementation", sourceRunId: stopped!.id,
    })).resolves.toMatchObject({ status: "approved" });
  });

  it("releases a queued repair that fails before creating a run without automatically replaying it", async () => {
    const { f, goal, original, run } = await exercise("AssertionError: wrong export path", true);
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    const effectId = `${goal.id}-push`;
    await store.write("effects", effectId, { kind: "push", goalId: goal.id, runId: original.id, status: "unknown" });
    await scheduler.tick();
    await scheduler.stop();
    const failed = await store.read<GoalRecord>("goals", goal.id);
    expect(failed).toMatchObject({ status: "failed", automaticRepairSourceRunId: original.id });
    expect(failed).not.toHaveProperty("recoveryRequest");
    expect(await store.list("runs")).toHaveLength(1);
    expect(await store.read("runs", original.id)).toEqual(original);
    await store.delete("effects", effectId);
    await scheduler.tick();
    await scheduler.stop();
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
    const recovery = new GoalRecoveryService({ store, now });
    await expect(recovery.request({
      goalId: goal.id, workspaceId: workspaceOpen.scope, requestId: "manual_repair",
      action: "retry-implementation", sourceRunId: original.id,
    })).resolves.toMatchObject({ status: "approved" });
  });

  async function interruptedRepair(goal: GoalRecord, original: WorkflowRun, step: "launching-implementation" | "prepare") {
    const requested = await new GoalRecoveryService({ store, now }).requestAutomaticRepair(workspaceOpen.scope, goal.id, original.id);
    const target = WorkflowRunSchema.parse({
      ...original, id: requested.recoveryRequest!.targetRunId, attempt: original.attempt + 1, retryOfRunId: original.id,
      automaticRepair: true, recoveryAction: "retry-implementation", currentStep: step,
      status: step === "prepare" ? "verifying" : "running", agentIds: [],
      finishedAt: undefined, stopReason: undefined, failureDiagnosis: undefined, verificationEvidenceIds: undefined,
    });
    await store.write("runs", target.id, target);
    return target;
  }

  it("reattaches to a checkpointed repair Agent even when its run has no Agent ids", async () => {
    const { f, goal, original, run } = await exercise("AssertionError: wrong export path", false);
    const target = await interruptedRepair(goal, original, "launching-implementation");
    await store.write(EXECUTION_CHECKPOINT_COLLECTION, target.id, {
      runId: target.id, goalId: goal.id, ownerWorkspaceId: SCOPE_A, executionWorkspaceId: target.workspaceId,
      worktreePath: target.worktreePath, stage: "implementing", implementationAgentId: "already-created", pendingAgentLaunch: null,
    });
    await recoverState({ store, deliveries: async () => { throw new Error("No remote reads expected"); }, now });
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    await scheduler.stop();
    expect(f.executor.resumeRun).toHaveBeenCalledTimes(1);
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
  });

  it("prepares and re-verifies edits from a repair interrupted before commit preparation", async () => {
    const { f, goal, original, run } = await exercise("AssertionError: wrong export path", true);
    const target = await interruptedRepair(goal, original, "prepare");
    await store.write("runs", target.id, { ...target, agentIds: ["repair"], repairSummary: "Fixed the export path" });
    f.git.hasTrackedChanges.mockResolvedValueOnce(true).mockResolvedValue(false);
    f.git.prepareBranch.mockImplementationOnce(async () => {
      expect(await f.git.hasTrackedChanges("/tmp/worktree")).toBe(true);
      return { branch: "goal/goal_1", headSha: HEAD, changedPaths: ["src/export.ts"] };
    });
    await recoverState({ store, deliveries: async () => { throw new Error("No remote reads expected"); }, now });
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    await scheduler.stop();
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "merged" });
    expect(f.git.prepareBranch).toHaveBeenCalledTimes(2);
    expect(f.verifier.verify).toHaveBeenCalledTimes(2);
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
  });

  it("preserves an unresolved push recorded during independent review", async () => {
    const { f, goal, original, run, reviewer } = await exercise("AssertionError: wrong export path", true);
    const effectId = `${goal.id}-push`;
    const effect = { schemaVersion: 1, id: effectId, kind: "push", goalId: goal.id, runId: original.id, status: "unknown", sha: HEAD };
    reviewer.mockImplementationOnce(async () => {
      await store.write("effects", effectId, effect);
      return "PASS";
    });
    const scheduler = new Scheduler({ store, now, services: { run } });
    await scheduler.tick();
    await scheduler.tick();
    await scheduler.stop();
    expect(f.git.push).not.toHaveBeenCalled();
    expect(await store.read("effects", effectId)).toEqual(effect);
    const failed = (await store.list<WorkflowRun>("runs")).find(run => run.automaticRepair)!;
    const recovery = new GoalRecoveryService({ store, now });
    const input = {
      goalId: goal.id, workspaceId: workspaceOpen.scope, requestId: "manual_repair",
      action: "retry-implementation" as const, sourceRunId: failed.id,
    };
    await expect(recovery.assertRequestCanBeReconciled(input)).resolves.toBe(true);
    await expect(recovery.request(input)).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    await store.write("effects", effectId, { ...effect, status: "failed", reconciliation: { result: "verified-absent" } });
    await expect(recovery.request(input)).resolves.toMatchObject({ status: "approved" });
  });

  it("honors a Goal pause during the final project lookup before push", async () => {
    const { f, goal, original, reviewer } = await exercise("AssertionError: wrong export path", true);
    await new GoalRecoveryService({ store, now }).requestAutomaticRepair(workspaceOpen.scope, goal.id, original.id);
    let checkingFinalPush = false;
    const remoteWrite = vi.fn();
    const workflow = pipeline(f, reviewer, async () => {
      if (checkingFinalPush) {
        const active = (await store.read<GoalRecord>("goals", goal.id))!;
        await store.write("goals", goal.id, { ...active, status: "paused", pausedAt: now(), revision: active.revision + 1 });
      }
      return workspaceOpen;
    });
    f.git.push.mockImplementationOnce(async ({ beforePush }: { beforePush: () => Promise<void> }) => {
      checkingFinalPush = true;
      await beforePush();
      remoteWrite();
      return { headSha: HEAD };
    });
    const scheduler = new Scheduler({ store, now, services: { run: async (_scope, dispatched) => {
      await workflow.recoverRequested(workspaceOpen, dispatched);
    } } });
    await scheduler.tick();
    await scheduler.stop();
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "paused" });
    expect(remoteWrite).not.toHaveBeenCalled();
  });
});

describe("WorkflowPipeline RSI behavioral evidence", () => {
  it("uses the recorded baseline and prepared candidate and rejects flat Red evidence", async () => {
    const f = fixtures();
    const goal = await seed("approved", [behavioralCheck], "rsi");
    f.executor.startRun.mockImplementationOnce(async (_workspace, _goal, run: WorkflowRun) => {
      Object.assign(run, { baseSha: BASE, worktreePath: "/tmp/worktree" });
      return { status: "idle" };
    });
    f.verifier.verify.mockImplementationOnce(async ({ run }: { run: WorkflowRun }) =>
      [{ ...f.evidence[0], runId: run.id, kind: "red", criterionId: behavioralCheck.id, command: behavioralCheck.command, exitCode: 0 }]);
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "verification-failed" });
    expect(f.verifier.verify).toHaveBeenCalledWith(expect.objectContaining({
      goalKind: "rsi", criteria: [behavioralCheck], run: expect.objectContaining({ baseSha: BASE, headSha: HEAD }),
    }));
    expect(f.git.push).not.toHaveBeenCalled();
  });

  it("fails a required RSI Red check when execution did not record a baseline", async () => {
    const f = fixtures();
    const goal = await seed("approved", [behavioralCheck], "rsi");
    f.executor.startRun.mockImplementationOnce(async (_workspace, _goal, run: WorkflowRun) => {
      run.worktreePath = "/tmp/worktree";
      return { status: "idle" };
    });
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "verification-failed" });
    expect(f.git.prepareBranch).not.toHaveBeenCalled();
    expect(f.verifier.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["flat", undefined],
    ["different baseline", { sha: "c".repeat(40), exitCode: 1, matchedOutput: behavioralCheck.baselineExpectedOutput }],
  ])("blocks a resumed RSI PR with %s evidence", async (_mode, baselineProof) => {
    const f = fixtures();
    const goal = await seed("pr-open", [behavioralCheck], "rsi");
    await store.write("runs", "run_1", { id: "run_1", goalId: goal.id, attempt: 1, baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree" });
    await store.write("evidence", "e1", { ...f.evidence[0], kind: "red", criterionId: behavioralCheck.id, command: behavioralCheck.command, exitCode: 0, baselineProof });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "blocked" });
    expect(f.github.merge).not.toHaveBeenCalled();
  });

  it("keeps recorded proof usable when delivery resumes for the same commits", async () => {
    const f = fixtures();
    const goal = await seed("pr-open", [behavioralCheck], "rsi");
    await store.write("runs", "run_1", { id: "run_1", goalId: goal.id, attempt: 1, baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree" });
    await store.write("evidence", "e1", f.evidence[0]);
    await store.write("evidence", "red", {
      ...f.evidence[0], id: "red", kind: "red", criterionId: behavioralCheck.id, command: behavioralCheck.command, exitCode: 0,
      baselineProof: { sha: BASE, exitCode: behavioralCheck.baselineExpectedExitCode, matchedOutput: behavioralCheck.baselineExpectedOutput },
    });
    await store.write("effects", `${goal.id}-pr`, { status: "confirmed", prNumber: 1 });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "awaiting-human" });
    expect(evaluateMerge).toHaveBeenCalled();
  });
});

describe("WorkflowPipeline independent review", () => {
  const optionalReview: AcceptanceCriterion[] = [AcceptanceCriterionSchema.parse({ id: "opt", description: "Optional independent review", kind: "independent_review", required: false })];

  function withReviewer(f: ReturnType<typeof fixtures>) {
    f.verifier.verify.mockImplementation(async (input: { reviewer?: (input: { run: WorkflowRun; cwd?: string }) => Promise<string> }) => {
      if (input.reviewer) await input.reviewer({ run: { id: "run_1" } as WorkflowRun, cwd: "/tmp/worktree" });
      return f.evidence;
    });
  }

  it("needs the overall verdict before the delivery continues", async () => {
    const f = fixtures();
    withReviewer(f);
    const reviewer = vi.fn(async () => "FAIL\n{\"criteria\":[{\"id\":\"opt\",\"status\":\"failed\",\"evidence\":\"the change is wrong\"}]}");
    const goal = await seed("approved", optionalReview);
    const result = await pipeline(f, reviewer).run(workspaceA, goal);
    expect(result.status).toBe("review-failed");
    expect(f.git.push).not.toHaveBeenCalled();
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(await store.read<WorkflowRun>("runs", result.runId)).toMatchObject({ status: "failed", currentStep: "review", stopReason: "Independent review did not pass", finishedAt: now() });
  });

  it("records one review result per criterion and asks the reviewer once", async () => {
    const f = fixtures();
    withReviewer(f);
    const reviewer = vi.fn(async () => "PASS\n{\"criteria\":[{\"id\":\"opt\",\"status\":\"passed\",\"evidence\":\"the change is fine\"}]}");
    const goal = await seed("approved", optionalReview);
    await pipeline(f, reviewer).run(workspaceA, goal);
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(f.git.push).toHaveBeenCalledTimes(1);
  });
});

describe("WorkflowPipeline CI and veto window", () => {
  it("keeps a queued pull request retryable", async () => {
    const f = fixtures();
    f.github.waitForChecks.mockResolvedValue({ outcome: "pending", passed: false, checks: [{ name: "CI", status: "PENDING" }] });
    const goal = await seed();
    const result = await pipeline(f, async () => "PASS").run(workspaceOpen, goal);
    expect(result.status).toBe("checks-pending");
    expect(f.github.merge).not.toHaveBeenCalled();
    expect(f.github.waitForChecks).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceOpen }));
    const stored = await store.read<GoalRecord>("goals", goal.id);
    expect(stored?.status).toBe("pr-open");
    const run = await store.read<WorkflowRun>("runs", result.runId);
    expect(run?.status).toBe("pr-open");
  });

  it("fails the goal when a check really failed", async () => {
    const f = fixtures();
    f.github.waitForChecks.mockResolvedValue({ outcome: "failed", passed: false, checks: [{ name: "CI", status: "FAILURE" }] });
    const goal = await seed();
    const result = await pipeline(f, async () => "PASS").run(workspaceOpen, goal);
    expect(result.status).toBe("checks-failed");
    expect(f.github.merge).not.toHaveBeenCalled();
    const stored = await store.read<GoalRecord>("goals", goal.id);
    expect(stored?.status).toBe("failed");
    const run = (await store.list<WorkflowRun>("runs"))[0];
    expect(run).toMatchObject({ status: "failed", currentStep: "checks", stopReason: "Required CI checks failed", finishedAt: now() });
  });

  it("keeps a manual-only PR open after checks on first delivery and resume", async () => {
    const f = fixtures();
    const workflow = pipeline(f, async () => "PASS");
    const goal = await seed();
    const repository = "gitea.example.test/team/repo";
    const remoteUrl = "https://gitea.example.test/team/repo.git";
    f.github.bindRepository.mockResolvedValue(repository);
    f.github.gitRemote.mockResolvedValue(remoteUrl);
    f.github.canAutomaticallyMerge.mockResolvedValue(false);
    f.verifier.verify.mockImplementation(async ({ run }: { run: WorkflowRun }) =>
      f.evidence.map(item => ({ ...item, runId: run.id })));

    await expect(workflow.run(workspaceOpen, goal)).resolves.toMatchObject({ status: "awaiting-human" });
    await expect(workflow.resumePr(workspaceOpen, goal)).resolves.toMatchObject({ status: "awaiting-human" });

    expect(f.github.waitForChecks).toHaveBeenCalledTimes(2);
    expect(f.github.waitForChecks).toHaveBeenLastCalledWith({
      workspace: workspaceOpen, branch: "goal/goal_1", prNumber: 1, headSha: HEAD,
    });
    expect(f.github.gitRemote).toHaveBeenLastCalledWith(repository, "/tmp/worktree");
    expect(f.git.push).toHaveBeenCalledWith(expect.objectContaining({ remoteUrl }));
    expect(f.git.remoteHead.mock.calls).toEqual(Array.from({ length: 3 }, () => ["goal/goal_1", "/tmp/worktree", remoteUrl]));
    expect(f.github.merge).not.toHaveBeenCalled();
    expect(await store.read("effects", "goal_1-merge")).toBeNull();
    expect(await store.read("goals", goal.id)).toMatchObject({ status: "pr-open" });
  });

  it.each(["merged", "changed-head", "interrupted", "merged-during-branch-lookup"] as const)(
    "reconciles a manual PR merge with a deleted goal branch (%s)",
    async outcome => {
      const f = fixtures();
      const workflow = pipeline(f, async () => "PASS");
      const goal = await seed();
      const repository = "gitea.example.test/team/repo";
      f.github.bindRepository.mockResolvedValue(repository);
      f.github.canAutomaticallyMerge.mockResolvedValue(false);
      f.verifier.verify.mockImplementation(async ({ run }: { run: WorkflowRun }) =>
        f.evidence.map(item => ({ ...item, runId: run.id })));
      const { runId } = await workflow.run(workspaceA, goal);
      const run = (await store.read<WorkflowRun>("runs", runId))!;
      const mergedAt = new Date(Date.parse(now()) - 1000).toISOString();
      await store.write("runs", runId, { ...run, baseBranch: "frozen-base" });
      f.git.remoteHead.mockClear().mockRejectedValue(new DomainError("EFFECT_UNKNOWN", "Remote branch not found: goal/goal_1"));
      f.github.inspectPr.mockResolvedValue({
        exists: true, state: "MERGED", headSha: outcome === "changed-head" ? BASE : HEAD, mergedSha: BASE, mergedAt,
      });
      if (outcome === "merged-during-branch-lookup") {
        f.github.inspectPr.mockResolvedValueOnce({ exists: true, state: "OPEN", headSha: HEAD });
      }

      if (outcome === "changed-head") {
        await expect(workflow.resumePr(workspaceA, goal)).rejects.toMatchObject({ code: "HEAD_CHANGED" });
        expect(await store.read("effects", "goal_1-merge")).toBeNull();
      } else if (outcome === "interrupted") {
        const compareAndSwap = store.compareAndSwap.bind(store);
        vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, predicate, next) => {
          if (collection === "goals") {
            expect(next).toMatchObject({ status: "merged" });
            expect(await store.read("effects", "goal_1-merge")).toMatchObject({ status: "confirmed" });
            throw new Error("interrupted before the Goal update");
          }
          return compareAndSwap(collection, id, predicate, next);
        });
        await expect(workflow.resumePr(workspaceA, goal)).rejects.toThrow("interrupted before the Goal update");
        vi.mocked(store.compareAndSwap).mockRestore();
        expect(await store.read("goals", goal.id)).toMatchObject({ status: "pr-open" });
        await recoverState({ store, deliveries: async () => ({ git: f.git as never, github: f.github as never }), now });
      } else {
        await expect(workflow.resumePr(workspaceA, goal)).resolves.toMatchObject({ status: "merged", runId });
      }

      expect(f.github.inspectPr).toHaveBeenCalledWith(1, undefined, { branch: "goal/goal_1", base: "frozen-base" });
      expect(f.git.remoteHead).toHaveBeenCalledTimes(outcome === "merged-during-branch-lookup" ? 1 : 0);
      expect(f.github.waitForChecks).not.toHaveBeenCalled();
      expect(f.github.merge).not.toHaveBeenCalled();
      if (outcome !== "changed-head") {
        expect(await store.read("effects", "goal_1-merge")).toMatchObject({ status: "confirmed", sha: BASE, repository, mergedAt });
        expect(await store.read("goals", goal.id)).toMatchObject({ status: "merged", mergedSha: BASE, mergedAt });
        expect(await store.read("runs", runId)).toMatchObject({ status: "merged", currentStep: "done", finishedAt: mergedAt });
      }
    },
  );

  it.each(["create", "merge"] as const)("blocks a Project pause at the initial Git provider %s boundary", async action => {
    const f = fixtures();
    let current = workspaceOpen;
    const goal = await seed();
    f.verifier.verify.mockImplementation(async ({ run }: { run: WorkflowRun }) =>
      f.evidence.map(item => ({ ...item, runId: run.id })));
    const provider = action === "create" ? f.github.createPr : f.github.merge;
    provider.mockImplementation(async ({ beforeWrite }) => {
      current = { ...workspaceOpen, paused: true };
      await beforeWrite();
      throw new Error("The provider must not write");
    });
    await expect(pipeline(f, async () => "PASS", async () => current).run(workspaceOpen, goal))
      .rejects.toThrow("no longer permits delivery writes");
    expect(await store.read("effects", action === "create" ? "goal_1-pr" : "goal_1-merge")).toMatchObject({ status: "pending" });
  });

  it("blocks a Project pause at the initial Git push boundary", async () => {
    const f = fixtures();
    let current = workspaceA;
    const goal = await seed();
    f.git.push.mockImplementation(async ({ beforePush }) => {
      current = { ...workspaceA, paused: true };
      await beforePush();
      throw new Error("Git must not push");
    });
    await expect(pipeline(f, async () => "PASS", async () => current).run(workspaceA, goal))
      .rejects.toThrow("no longer permits delivery writes");
    expect(await store.read("effects", "goal_1-push")).toMatchObject({ status: "pending" });
    expect(f.github.createPr).not.toHaveBeenCalled();
  });

  it("rejects a resumed PR when its stored repository differs from the push", async () => {
    const f = fixtures();
    const workflow = pipeline(f, async () => "PASS");
    const goal = await seed();
    f.github.bindRepository.mockResolvedValue("gitea.example.test/team/repo");
    await workflow.run(workspaceA, goal);
    const effect = (await store.read<Effect>("effects", "goal_1-pr"))!;
    await store.write("effects", effect.id, { ...effect, repository: "gitea.example.test/team/other" });
    f.github.gitRemote.mockClear();
    f.git.remoteHead.mockClear();

    await expect(workflow.resumePr(workspaceA, goal)).rejects.toThrow("bound to different repositories");

    expect(f.github.gitRemote).not.toHaveBeenCalled();
    expect(f.git.remoteHead).not.toHaveBeenCalled();
    expect(f.github.waitForChecks).not.toHaveBeenCalled();
  });

  it("restores the full veto window for a record without a deadline", async () => {
    const f = fixtures();
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "pr-open", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review", label: "review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: HEAD });
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "confirmed", prNumber: 7, sha: HEAD });
    const goal = await seed("pr-open");
    const result = await pipeline(f, async () => "PASS").resumePr(workspaceA, goal);
    expect(result.status).toBe("awaiting-human");
    expect(f.github.merge).not.toHaveBeenCalled();
    const stored = await store.read<GoalRecord>("goals", goal.id);
    expect(stored?.mergeReadyAt).toBe(new Date(Date.parse(now()) + workspaceA.vetoWindowMinutes * 60_000).toISOString());
  });

  it("judges the risk of a resumed pull request on the committed change", async () => {
    const f = fixtures();
    f.git.diffPaths.mockResolvedValue(["src/export.ts"]);
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "pr-open", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review", label: "review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: HEAD });
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "confirmed", prNumber: 7, sha: HEAD });
    const goal = await seed("pr-open");
    await pipeline(f, async () => "PASS").resumePr(workspaceOpen, goal);
    expect(f.git.diffPaths).toHaveBeenCalledWith(HEAD, HEAD, "/tmp/worktree");
    expect(f.git.changedPaths).not.toHaveBeenCalled();
    expect(evaluateMerge).toHaveBeenCalledWith(expect.objectContaining({ changedPaths: ["src/export.ts"], reviewedSha: HEAD }));
  });
});

describe("WorkflowPipeline push recovery", () => {
  const branch = "goal/goal_1";
  const effectId = "goal_1-push";
  const branchAbsent = () => new DomainError("EFFECT_UNKNOWN", `Remote branch not found: ${branch}`);

  async function failedPush(requireActiveProject?: (scope: string) => Promise<ProjectConfig>) {
    const f = fixtures();
    const acceptance = AcceptanceCriterionSchema.parse({
      id: "export", description: "Export succeeds", kind: "objective_gate", command: ["npm", "test"], required: true,
    });
    const goal = GoalRecordSchema.parse({ ...await seed("approved", [acceptance]), specHash: "reviewed_spec" });
    await store.write("goals", goal.id, goal);
    f.verifier.verify.mockImplementation(async ({ run }: { run: WorkflowRun }) => [
      { ...f.evidence[0], kind: "command", criterionId: acceptance.id, runId: run.id },
    ]);
    const reviewer = vi.fn().mockResolvedValue("PASS");
    const workflow = pipeline(f, reviewer, requireActiveProject);
    f.git.push.mockRejectedValueOnce(new Error("temporary push failure"));
    await expect(workflow.run(workspaceA, goal)).rejects.toThrow("temporary push failure");
    const [source] = await store.list<WorkflowRun>("runs");
    expect(source).toMatchObject({ currentStep: "push", status: "failed", headSha: HEAD, finishedAt: now() });
    expect(await store.read("effects", effectId)).toMatchObject({ status: "pending", branch, sha: HEAD });
    const recovery = new GoalRecoveryService({ store, now });
    const reconcile = () => reconcileGoalEffects({
      store, goalId: goal.id, deliveries: async () => ({ git: f.git as never, github: f.github as never }), now,
    });
    const request = async (sourceRunId = source.id) => {
      const input = { workspaceId: SCOPE_A, goalId: goal.id, action: "retry-delivery" as const, requestId: `retry_${sourceRunId}`, sourceRunId };
      await expect(recovery.assertRequestCanBeReconciled(input)).resolves.toBe(true);
      f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
      await expect(reconcile()).resolves.toMatchObject({ verifiedAbsent: [effectId], blocked: [] });
      return recovery.request(input);
    };
    return { f, goal, source, workflow, reviewer, recovery, request, reconcile };
  }

  it("reconciles the pending push and retries only delivery on the same branch and reviewed SHA", async () => {
    const { f, source, workflow, reviewer, request } = await failedPush();
    const requested = await request();
    f.git.remoteHead.mockImplementationOnce(async () => {
      expect(await store.read("effects", effectId)).toMatchObject({ status: "pending" });
      expect(await store.list("effect-history")).toContainEqual(expect.objectContaining({
        runId: source.id, reconciliation: { result: "verified-absent", at: now(), reason: expect.any(String) },
      }));
      throw branchAbsent();
    });
    f.github.preflight.mockImplementationOnce(async () => {
      expect(await store.read("effects", effectId)).toMatchObject({
        status: "failed", reconciliation: { result: "verified-absent" },
      });
    });

    const result = await workflow.recoverRequested(workspaceA, requested);

    expect(result.status).toBe("awaiting-human");
    expect(f.github.preflight).toHaveBeenCalledTimes(2);
    expect(f.github.preflight).toHaveBeenLastCalledWith(workspaceA, source.worktreePath);
    expect(f.git.push).toHaveBeenCalledTimes(2);
    expect(f.git.push).toHaveBeenLastCalledWith(expect.objectContaining({
      branch, sha: HEAD, createOnly: true, run: expect.objectContaining({
        id: result.runId, currentStep: "push", baseSha: source.baseSha, headSha: HEAD,
        specHash: source.specHash, worktreePath: source.worktreePath, verificationEvidenceIds: source.verificationEvidenceIds,
      }),
    }));
    expect(f.executor.startRun).toHaveBeenCalledOnce();
    expect(f.executor.resumeRun).not.toHaveBeenCalled();
    expect(f.executor.retryImplementation).not.toHaveBeenCalled();
    expect(f.verifier.verify).toHaveBeenCalledOnce();
    expect(reviewer).toHaveBeenCalledOnce();
    expect(f.github.createPr).toHaveBeenCalledOnce();
    expect(f.github.merge).not.toHaveBeenCalled();
    expect(await store.read("effects", effectId)).toMatchObject({ runId: result.runId, status: "confirmed", branch, sha: HEAD });
    expect(await store.list("effect-history")).toContainEqual(expect.objectContaining({
      runId: source.id, status: "failed", reconciliation: { result: "verified-absent", at: now(), reason: expect.any(String) },
    }));
  });

  it("leaves a competing remote branch untouched for reconciliation", async () => {
    const { f, workflow, request, reconcile } = await failedPush();
    const requested = await request();
    f.git.remoteHead.mockResolvedValue(BASE);

    await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toThrow(/different commit after reconciliation/i);

    expect(f.git.push).toHaveBeenCalledOnce();
    expect(f.github.createPr).not.toHaveBeenCalled();
    expect(await store.read("effects", effectId)).toMatchObject({ status: "pending", branch, sha: HEAD });
    await expect(reconcile()).resolves.toMatchObject({ confirmed: [], blocked: [{ effectId, kind: "push" }] });
  });

  it("continues to the PR when the reviewed SHA appeared on the remote without issuing another push", async () => {
    const { f, workflow, request } = await failedPush();
    const requested = await request();

    await expect(workflow.recoverRequested(workspaceA, requested)).resolves.toMatchObject({ status: "awaiting-human" });

    expect(f.git.push).toHaveBeenCalledOnce();
    expect(f.github.createPr).toHaveBeenCalledOnce();
    expect(await store.read("effects", effectId)).toMatchObject({ status: "confirmed", branch, sha: HEAD });
  });

  it("uses the pinned repository and explicit remote through push retry and PR creation", async () => {
    const { f, workflow, request } = await failedPush();
    const requested = await request();
    const repository = "gitea.example.test/team/repo";
    const remoteUrl = "https://gitea.example.test/team/repo.git";
    const absent = await store.read("effects", effectId);
    await store.write("effects", effectId, { ...(absent as object), repository });
    f.github.gitRemote.mockResolvedValue(remoteUrl);
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());

    await expect(workflow.recoverRequested(workspaceA, requested)).resolves.toMatchObject({ status: "awaiting-human" });

    expect(f.github.bindRepository).toHaveBeenCalledWith(repository, "/tmp/worktree");
    expect(f.github.gitRemote).toHaveBeenCalledWith(repository, "/tmp/worktree");
    expect(f.git.push).toHaveBeenLastCalledWith(expect.objectContaining({ remoteUrl, createOnly: true }));
    expect(f.git.remoteHead).toHaveBeenLastCalledWith(branch, "/tmp/worktree", remoteUrl);
    expect(await store.read("effects", effectId)).toMatchObject({ status: "confirmed", repository });
    expect(await store.read("effects", "goal_1-pr")).toMatchObject({ status: "confirmed", repository });
  });

  it("checks the live project after reading the recovered PR branch and before creation", async () => {
    let current = workspaceA;
    const { f, workflow, request } = await failedPush(async () => current);
    const requested = await request();
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent()).mockImplementationOnce(async () => {
      current = { ...workspaceA, paused: true };
      return HEAD;
    });

    await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toThrow("no longer permits delivery writes");

    expect(f.github.createPr).not.toHaveBeenCalled();
    expect(await store.read("effects", effectId)).toMatchObject({ status: "confirmed" });
    expect(await store.read("effects", "goal_1-pr")).toMatchObject({ status: "pending" });
  });

  it.each([
    { automationMode: "observe" as const }, { repoPath: "/moved" }, { baseBranch: "other" }, { scope: projectScope("other") },
  ])("blocks a retry when preflight changes the live project to %o", async change => {
    let current = workspaceA;
    const { f, request, workflow } = await failedPush(async () => current);
    const requested = await request();
    f.github.preflight.mockImplementationOnce(async () => { current = { ...workspaceA, ...change }; });
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());

    await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toThrow(/project/i);

    expect(f.git.push).toHaveBeenCalledOnce();
    expect(f.github.createPr).not.toHaveBeenCalled();
  });

  it("rechecks tracked cleanliness when the final diff lookup modifies the worktree", async () => {
    const { f, request, workflow } = await failedPush();
    const requested = await request();
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
    f.git.diffPaths.mockResolvedValueOnce(["src/export.ts"]).mockImplementationOnce(async () => {
      f.git.hasTrackedChanges.mockResolvedValue(true);
      return ["src/export.ts"];
    });

    await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toMatchObject({ code: "HEAD_CHANGED" });

    expect(f.git.push).toHaveBeenCalledOnce();
    expect(f.github.createPr).not.toHaveBeenCalled();
  });

  it.each(["startup", "same-request", "new-request"] as const)("recovers an interrupted pending PR through %s", async recoveryPath => {
    const { f, source, workflow, request, reconcile, recovery } = await failedPush();
    const requested = await request();
    const intent = requested.recoveryRequest!;
    const target = {
      ...source, id: intent.targetRunId, attempt: 2, retryOfRunId: source.id,
      recoveryAction: "retry-delivery" as const, finishedAt: undefined, stopReason: undefined, status: "pr-open", currentStep: "pr",
    };
    await store.write("runs", target.id, target);
    await store.write("effects", effectId, {
      schemaVersion: 1, id: effectId, goalId: source.goalId, runId: target.id, kind: "push", status: "confirmed", branch, sha: HEAD,
    });
    const prId = `${source.goalId}-pr`;
    await store.write("effects", prId, {
      schemaVersion: 1, id: prId, goalId: source.goalId, runId: target.id, kind: "pr", status: "pending", branch, sha: HEAD,
    });
    await recoverState({ store, deliveries: async () => ({ git: f.git as never, github: f.github as never }), now });
    let admitted = requested;
    if (recoveryPath !== "startup") {
      await store.write("goals", requested.id, { ...requested, status: "failed" });
      await store.write("runs", target.id, { ...target, status: "failed", stopReason: "Interrupted while creating the PR" });
      const input = {
        workspaceId: SCOPE_A, goalId: requested.id, action: "retry-delivery" as const,
        requestId: recoveryPath === "same-request" ? intent.id : "retry_after_interrupted_pr",
        sourceRunId: recoveryPath === "same-request" ? source.id : target.id,
      };
      await expect(recovery.assertRequestCanBeReconciled(input)).resolves.toBe(true);
      await expect(reconcile()).resolves.toMatchObject({ verifiedAbsent: [prId], blocked: [] });
      admitted = await recovery.request(input);
      expect(admitted.recoveryRequest?.targetRunId === target.id).toBe(recoveryPath === "same-request");
    }

    await expect(workflow.recoverRequested(workspaceA, admitted)).resolves.toMatchObject({ status: "awaiting-human" });

    expect(f.git.push).toHaveBeenCalledOnce();
    expect(f.github.createPr).toHaveBeenCalledOnce();
    expect(await store.read("effects", prId)).toMatchObject({ status: "confirmed", branch, sha: HEAD });
    const resumed = await store.read<WorkflowRun>("runs", admitted.recoveryRequest!.targetRunId);
    expect(resumed).toMatchObject({ status: "pr-open" });
    expect(resumed).not.toHaveProperty("stopReason");
  });

  it.each([
    "VERIFICATION_FAILED", "EFFECT_UNKNOWN",
  ] as const)("uses the original evidence on a second retry after a failed create-only push (%s)", async code => {
    const { f, source, workflow, reviewer, request } = await failedPush();
    const requested = await request();
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
    f.git.push.mockImplementationOnce(async input => {
      expect(input.createOnly).toBe(true);
      throw new DomainError(code, "push outcome requires reconciliation");
    });

    await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toMatchObject({ code });
    expect(f.github.createPr).not.toHaveBeenCalled();
    expect(await store.read("effects", effectId)).toMatchObject({ status: "pending", branch, sha: HEAD });

    const targetId = requested.recoveryRequest!.targetRunId;
    if (code === "EFFECT_UNKNOWN") {
      const target = (await store.read<WorkflowRun>("runs", targetId))!;
      await store.write("runs", target.id, { ...target, finishedAt: undefined });
    }
    const next = await request(targetId);
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
    const result = await workflow.recoverRequested(workspaceA, next);

    expect(result.status).toBe("awaiting-human");
    expect(await store.read<WorkflowRun>("runs", result.runId)).toMatchObject({ verificationEvidenceIds: source.verificationEvidenceIds });
    expect(f.verifier.verify).toHaveBeenCalledOnce();
    expect(reviewer).toHaveBeenCalledOnce();
    expect(f.github.createPr).toHaveBeenCalledOnce();
  });

  it("requires fresh RPC reconciliation when an admitted push retry restarts with a pending intent", async () => {
    const { f, source, workflow, request, recovery, reconcile } = await failedPush();
    const requested = await request();
    const intent = requested.recoveryRequest!;
    const target = {
      ...source, id: intent.targetRunId, attempt: 2, retryOfRunId: source.id,
      recoveryAction: "retry-delivery" as const, finishedAt: undefined, status: "pr-open",
    };
    await store.write("runs", target.id, target);
    await store.write("effects", effectId, {
      schemaVersion: 1, id: effectId, goalId: source.goalId, runId: target.id, kind: "push", status: "pending", branch, sha: HEAD,
    });
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
    await recoverState({ store, deliveries: async () => ({ git: f.git as never, github: f.github as never }), now });

    await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toThrow("requires fresh remote reconciliation");
    expect(f.git.push).toHaveBeenCalledOnce();
    expect(await store.read("runs", target.id)).toMatchObject({ status: "failed", currentStep: "push" });

    const input = {
      workspaceId: SCOPE_A, goalId: source.goalId, action: "retry-delivery" as const,
      requestId: intent.id, sourceRunId: source.id,
    };
    await expect(recovery.assertRequestCanBeReconciled(input)).resolves.toBe(true);
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
    await expect(reconcile()).resolves.toMatchObject({ verifiedAbsent: [effectId], blocked: [] });
    const admitted = await recovery.request(input);
    f.git.remoteHead.mockRejectedValueOnce(branchAbsent());
    await expect(workflow.recoverRequested(workspaceA, admitted)).resolves.toMatchObject({ status: "awaiting-human", runId: target.id });
    expect(f.git.push).toHaveBeenCalledTimes(2);
    expect(f.git.push).toHaveBeenLastCalledWith(expect.objectContaining({ branch, sha: HEAD, createOnly: true }));
  });

  it.each(["preflight", "dirty", "spec", "base", "evidence", "effect"] as const)(
    "blocks the push retry when %s no longer permits delivery",
    async changed => {
      const { f, source, workflow, request } = await failedPush();
      const requested = await request();
      f.github.preflight.mockImplementationOnce(async () => {
        if (changed === "preflight") throw new Error("PR routing unavailable");
        if (changed === "dirty") f.git.hasTrackedChanges.mockResolvedValue(true);
        if (changed === "spec") {
          const current = (await store.read<GoalRecord>("goals", requested.id))!;
          await store.write("goals", current.id, { ...current, specHash: "changed" });
        }
        if (changed === "base") await store.write("runs", source.id, { ...source, baseSha: BASE });
        if (changed === "evidence") await store.delete("evidence", source.verificationEvidenceIds![1]);
        if (changed === "effect") {
          const current = await store.read<Effect>("effects", effectId);
          await store.write("effects", effectId, { ...current, status: "unknown" });
        }
      });
      f.git.remoteHead.mockRejectedValueOnce(branchAbsent());

      await expect(workflow.recoverRequested(workspaceA, requested)).rejects.toThrow();

      expect(f.git.push).toHaveBeenCalledOnce();
      expect(f.github.createPr).not.toHaveBeenCalled();
      const status = changed === "preflight" ? "failed" : changed === "effect" ? "unknown" : "pending";
      expect(await store.read("effects", effectId)).toMatchObject({ status });
    },
  );
});

describe("WorkflowPipeline pull request delivery", () => {
  it("resumes delivery with an optional not-run check that has no observed SHA", async () => {
    const f = fixtures();
    const required = AcceptanceCriterionSchema.parse({
      id: "required_export", description: "Export succeeds", kind: "objective_gate",
      command: ["npm", "test"], required: true,
    });
    const optional = AcceptanceCriterionSchema.parse({
      id: "optional_browser", description: "Browser check", kind: "objective_gate",
      command: ["npm", "run", "browser-test"], required: false,
    });
    const spec = GoalSpecSchema.parse({
      title: "Export", problem: "No export", desiredOutcome: "CSV export", nonGoals: [], users: [],
      constraints: [], acceptanceCriteria: [required, optional], allowedPaths: [], forbiddenPaths: [],
      requiredEvidence: [], manualApprovalTriggers: [],
    });
    const original = await seed("failed", [required, optional]);
    const goal = GoalRecordSchema.parse({ ...original, spec, specHash: "spec_optional_not_run" });
    await store.write("goals", goal.id, goal);
    const evidenceIds = ["required_export_evidence", "review_evidence", "optional_browser_evidence"];
    const source = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "source_optional_not_run", goalId: goal.id, attempt: 1, status: "failed",
      currentStep: "pr", startedAt: now(), specHash: goal.specHash, ownerWorkspaceId: SCOPE_A,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", workspaceId: "execution",
      agentIds: [], verificationEvidenceIds: evidenceIds,
    });
    await store.write("runs", source.id, source);
    await store.write("evidence", evidenceIds[0]!, {
      schemaVersion: 1, id: evidenceIds[0]!, goalId: goal.id, runId: source.id, kind: "command",
      criterionId: required.id, label: required.description, status: "passed", required: true,
      observedSha: HEAD, createdAt: now(), summary: "PASS", command: required.command, exitCode: 0,
    });
    await store.write("evidence", evidenceIds[1]!, {
      schemaVersion: 1, id: evidenceIds[1]!, goalId: goal.id, runId: source.id, kind: "review",
      label: "Independent review", status: "passed", required: true,
      observedSha: HEAD, createdAt: now(), summary: "PASS",
    });
    await store.write("evidence", evidenceIds[2]!, {
      schemaVersion: 1, id: evidenceIds[2]!, goalId: goal.id, runId: source.id, kind: "command",
      criterionId: optional.id, label: optional.description, status: "not_run", required: false,
      createdAt: now(), summary: "Optional check unavailable", reason: "No browser runner configured",
      command: optional.command,
    });
    await store.write("effects", `${goal.id}-push`, {
      schemaVersion: 1, id: `${goal.id}-push`, goalId: goal.id, runId: source.id,
      kind: "push", status: "confirmed", sha: HEAD,
    });
    const requested = await new GoalRecoveryService({ store, now }).request({
      workspaceId: SCOPE_A, goalId: goal.id, action: "retry-delivery",
      requestId: "optional_not_run_delivery", sourceRunId: source.id,
    });

    const result = await pipeline(f).recoverRequested(workspaceOpen, requested);

    expect(result.status).toBe("merged");
    expect(f.github.waitForChecks).toHaveBeenCalledOnce();
    expect(f.github.merge).toHaveBeenCalledOnce();
  });

  it.each(["evidence", "run", "spec"] as const)("blocks merge when persisted %s bindings change during CI", async change => {
    const f = fixtures();
    const goal = GoalRecordSchema.parse({
      ...await seed("pr-open"), status: "pr-open", specHash: "spec_ci",
      mergeReadyAt: now(),
    });
    await store.write("goals", goal.id, goal);
    const run = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "run_1", goalId: goal.id, attempt: 1, status: "pr-open",
      currentStep: "checks", startedAt: now(), specHash: goal.specHash, ownerWorkspaceId: SCOPE_A,
      baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [],
      verificationEvidenceIds: ["e1"],
    });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", {
      schemaVersion: 1, id: "e1", goalId: goal.id, runId: run.id, kind: "review",
      label: "Review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS",
    });
    await store.write("effects", `${goal.id}-push`, {
      schemaVersion: 1, id: `${goal.id}-push`, goalId: goal.id, runId: run.id,
      kind: "push", status: "confirmed", sha: HEAD,
    });
    await store.write("effects", `${goal.id}-pr`, {
      schemaVersion: 1, id: `${goal.id}-pr`, goalId: goal.id, runId: run.id,
      kind: "pr", status: "confirmed", sha: HEAD, prNumber: 9,
    });
    f.github.waitForChecks.mockImplementation(async () => {
      if (change === "evidence") await store.write("evidence", "e1", {
        ...(await store.read<Record<string, unknown>>("evidence", "e1"))!, status: "failed",
      });
      else if (change === "run") await store.write("runs", run.id, { ...run, verificationEvidenceIds: [] });
      else await store.write("goals", goal.id, { ...goal, specHash: "changed_spec_during_ci" });
      return { outcome: "passed", passed: true, checks: [{ name: "required", status: "SUCCESS" }] };
    });

    await expect(pipeline(f).resumePr(workspaceOpen, goal)).rejects.toMatchObject({
      code: change === "spec" ? "GOAL_CHANGED" : expect.any(String),
    });

    expect(f.github.merge).not.toHaveBeenCalled();
  });

  it("records the branch and the reviewed commit on the pending pull request", async () => {
    const f = fixtures();
    const writes = vi.spyOn(store, "write");
    const goal = await seed();
    await pipeline(f, async () => "PASS").run(workspaceA, goal);
    const pending = writes.mock.calls.find(([collection, id, value]) => collection === "effects" && id === "goal_1-pr" && (value as Effect).status === "pending");
    expect(pending?.[2]).toMatchObject({ branch: "goal/goal_1", sha: HEAD });
    const confirmed = writes.mock.calls.find(([collection, id, value]) => collection === "effects" && id === "goal_1-pr" && (value as Effect).status === "confirmed");
    expect(confirmed?.[2]).toMatchObject({ branch: "goal/goal_1", sha: HEAD, prNumber: 1 });
  });

  it("opens no pull request when the remote branch does not carry the reviewed commit", async () => {
    const f = fixtures();
    f.git.remoteHead.mockResolvedValue("c".repeat(40));
    const goal = await seed();
    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow(/does not carry the reviewed commit/i);
    expect(f.github.createPr).not.toHaveBeenCalled();
  });

  it("records no pull request that carries another commit", async () => {
    const f = fixtures();
    f.github.createPr.mockResolvedValue({ number: 1, url: "https://example.test/pull/1", headSha: "c".repeat(40) });
    const goal = await seed();
    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow(/does not carry the reviewed commit/i);
    expect(await store.read<Effect>("effects", "goal_1-pr")).toMatchObject({ status: "pending" });
  });

  it("retries a pull request that was never opened instead of leaving it pending", async () => {
    const f = fixtures();
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "reviewing", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review", label: "review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: HEAD });
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "pending", branch: "goal/goal_1", sha: HEAD });
    const goal = await seed("reviewing");
    await pipeline(f, async () => "PASS").resumePr(workspaceA, goal);
    expect(f.github.createPr).toHaveBeenCalledTimes(1);
    expect(await store.read<Effect>("effects", "goal_1-pr")).toMatchObject({ status: "confirmed", prNumber: 1, sha: HEAD, branch: "goal/goal_1" });
  });

  it("retries PR creation after a confirmed push and reuses a same-SHA PR that appeared meanwhile", async () => {
    const f = fixtures();
    const retryImplementation = vi.fn();
    Object.assign(f.executor, { retryImplementation });
    const acceptance = AcceptanceCriterionSchema.parse({
      id: "export", description: "Export succeeds", kind: "objective_gate",
      command: ["npm", "test"], required: true,
    });
    const confirmedSpec = GoalSpecSchema.parse({
      title: "Export", problem: "No export", desiredOutcome: "CSV export", nonGoals: [], users: [],
      constraints: [], acceptanceCriteria: [acceptance], allowedPaths: [], forbiddenPaths: [],
      requiredEvidence: [], manualApprovalTriggers: [],
    });
    f.verifier.verify.mockImplementation(async (input: { run: WorkflowRun }) => [
      {
        schemaVersion: 1, id: "export_evidence", goalId: input.run.goalId, runId: input.run.id,
        kind: "command", criterionId: acceptance.id, label: acceptance.description,
        status: "passed", required: true, observedSha: input.run.headSha, createdAt: now(), summary: "PASS",
        command: acceptance.command, exitCode: 0,
      },
      ...f.evidence.map(item => ({
        ...item, goalId: input.run.goalId, runId: input.run.id, observedSha: input.run.headSha,
      })),
    ]);
    let remotePrExists = false;
    const gh = vi.fn(async (argv: string[]) => {
      const command = argv.slice(1, 3).join(" ");
      if (command === "pr list") {
        const rows = remotePrExists ? [{
          number: 9, url: "https://example.test/pull/9", state: "OPEN", headRefOid: HEAD,
        }] : [];
        return { exitCode: 0, stdout: JSON.stringify(rows), stderr: "", timedOut: false, durationMs: 1 };
      }
      if (command === "pr create") {
        return { exitCode: 1, stdout: "", stderr: "temporary transport failure", timedOut: false, durationMs: 1 };
      }
      return { exitCode: 0, stdout: "{}", stderr: "", timedOut: false, durationMs: 1 };
    });
    const github = new GitHubDelivery({
      command: gh,
      git: vi.fn().mockResolvedValue({
        exitCode: 0, stdout: "git@github.com:acme/widgets.git\n", stderr: "", timedOut: false, durationMs: 1,
      }),
    });
    const deliveryFixtures = { ...f, github: github as unknown as typeof f.github };
    const createdGoal = GoalRecordSchema.parse({
      ...await seed(), acceptance: [acceptance], spec: confirmedSpec,
      specHash: "spec_hash_delivery",
    });
    await store.write("goals", createdGoal.id, createdGoal);
    const workflow = pipeline(deliveryFixtures, async () => "PASS");

    await expect(workflow.run(workspaceA, createdGoal)).rejects.toThrow(/temporary transport failure/i);
    const source = (await store.list<WorkflowRun>("runs"))[0];
    expect(source).toMatchObject({ currentStep: "pr", status: "failed", headSha: HEAD, baseSha: HEAD });
    expect(await store.read<Effect>("effects", `${createdGoal.id}-push`)).toMatchObject({ status: "confirmed", sha: HEAD });
    expect(await store.read<Effect>("effects", `${createdGoal.id}-pr`)).toMatchObject({ status: "pending", sha: HEAD });

    const reconciled = await reconcileGoalEffects({
      store,
      goalId: createdGoal.id,
      deliveries: async () => ({ git: f.git as never, github }),
      now,
    });
    expect(reconciled.verifiedAbsent).toEqual([`${createdGoal.id}-pr`]);

    const recovery = new GoalRecoveryService({ store, now });
    const requested = await recovery.request({
      workspaceId: SCOPE_A,
      goalId: createdGoal.id,
      action: "retry-delivery",
      requestId: "retry_missing_pr",
      sourceRunId: source.id,
    });
    remotePrExists = true;
    const retried = await workflow.recoverRequested(workspaceA, requested);

    expect(retried.status).toBe("awaiting-human");
    expect(f.executor.startRun).toHaveBeenCalledTimes(1);
    expect(retryImplementation).not.toHaveBeenCalled();
    expect(f.git.push).toHaveBeenCalledTimes(1);
    expect(gh.mock.calls.filter(([argv]) => argv[1] === "pr" && argv[2] === "create")).toHaveLength(1);
    expect(gh.mock.calls.filter(([argv]) => argv[1] === "pr" && argv[2] === "list")).toHaveLength(3);
    expect(await store.read<Effect>("effects", `${createdGoal.id}-pr`)).toMatchObject({
      status: "confirmed", prNumber: 9, sha: HEAD,
    });
    expect(await store.list("effect-history")).toContainEqual(expect.objectContaining({
      status: "failed",
      reconciliation: expect.objectContaining({ result: "verified-absent" }),
    }));
    const target = await store.read<WorkflowRun>("runs", requested.recoveryRequest!.targetRunId);
    expect(target).toMatchObject({ retryOfRunId: source.id, recoveryAction: "retry-delivery", headSha: HEAD });
    expect(target?.verificationEvidenceIds).toEqual(source.verificationEvidenceIds);
  });
});
