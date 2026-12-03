import { randomUUID } from "node:crypto";
import type { AcceptanceCriterion, Effect, EvidenceRecord, GoalRecord, GoalRecoveryAction, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { transitionGoal } from "../goals/lifecycle";
import { StateStore } from "../state/store";
import type { GitDelivery, GitHubDelivery } from "../delivery";
import { NO_CHANGES } from "../delivery";
import type { PaseoExecutor } from "./paseo";
import { EXECUTION_CHECKPOINT_COLLECTION, type ExecutionCheckpoint } from "./checkpoint";
import { hasRsiBaselineExpectation, isRequiredRsiBehavioralCheck } from "../rsi/policy";
import type { Verifier } from "../verification/verifier";
import { evaluateReview } from "../verification/review";
import { evaluateMerge, hasRequiredEvidence } from "../security/policy";
import { appendWorkflowBranchReceipt, assertWorkflowBranchReviewComplete, markWorkflowBranchReviewed } from "../projects/workflow-branch-review";

/**
 * The independent reviewer. It receives the confirmed goal — which carries the acceptance
 * criteria — together with the criteria under review, and answers with a first-line verdict
 * of PASS, FAIL or BLOCKED followed by a JSON criteria report. The parser and the per
 * criterion evaluation live in `server/verification/review`; the pipeline only decides what
 * is reviewed, what is recorded and when the delivery may continue.
 */
export type Reviewer = (input: { goal: GoalRecord; run: WorkflowRun; cwd: string; criteria: AcceptanceCriterion[] }) => Promise<string>;

export type PipelineOptions = {
  store: StateStore; executor: PaseoExecutor; verifier: Verifier; git: GitDelivery; github: GitHubDelivery; now?: () => string;
  reviewer?: Reviewer;
};

/** The step a resumed run continues from. */
type ResumePoint = "prepare" | "verify";

function hasRsiBehavioralEvidence(goal: GoalRecord, run: WorkflowRun, evidence: EvidenceRecord[]): boolean {
  if (goal.kind !== "rsi") return true;
  const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
  return criteria.filter(isRequiredRsiBehavioralCheck).every(criterion =>
    hasRsiBaselineExpectation(criterion) && run.baseSha && run.baseSha !== run.headSha && evidence.some(item => {
      const proof = item.baselineProof;
      return (item.runId === run.id || run.recoveryAction === "retry-delivery" && item.runId === run.retryOfRunId)
        && item.goalId === goal.id && item.criterionId === criterion.id
        && item.kind === criterion.kind && item.status === "passed" && item.observedSha === run.headSha && item.exitCode === 0
        && JSON.stringify(item.command) === JSON.stringify(criterion.command)
        && proof?.sha === run.baseSha && proof?.exitCode === criterion.baselineExpectedExitCode
        && proof.matchedOutput === criterion.baselineExpectedOutput;
    }));
}

function isValidDeliveryEvidenceBinding(item: EvidenceRecord, goalId: string, runId: string, headSha: string): boolean {
  if (item.goalId !== goalId || item.runId !== runId
    || !["command", "red", "break", "review", "real_use", "diff", "pr", "screenshot"].includes(item.kind)
    || !["passed", "failed", "not_run"].includes(item.status)
    || item.required !== false && item.status !== "passed") return false;
  return item.required === false && item.status === "not_run"
    ? !item.observedSha || item.observedSha === headSha
    : item.observedSha === headSha;
}

function hasCompleteDeliveryEvidenceBinding(
  evidence: EvidenceRecord[],
  verificationIds: Set<string>,
  goalId: string,
  runId: string,
  headSha: string,
): boolean {
  const boundIds = new Set(evidence.map(item => item.id));
  return evidence.length === verificationIds.size && boundIds.size === verificationIds.size
    && [...verificationIds].every(id => boundIds.has(id))
    && evidence.every(item => verificationIds.has(item.id)
      && isValidDeliveryEvidenceBinding(item, goalId, runId, headSha));
}

function identifiedPendingAgentLaunch(checkpoint?: ExecutionCheckpoint | null): boolean {
  if (!checkpoint?.pendingAgentLaunch) return false;
  const agentId = checkpoint.pendingAgentLaunch === "planner"
    ? checkpoint.plannerAgentId
    : checkpoint.implementationAgentId;
  return Boolean(agentId && checkpoint.pendingAgentLaunchReason?.startsWith(`agent:${agentId};`));
}

export class WorkflowPipeline {
  private store: StateStore;
  private executor: PaseoExecutor;
  private verifier: Verifier;
  private git: GitDelivery;
  private github: GitHubDelivery;
  private now: () => string;
  private reviewer?: PipelineOptions["reviewer"];
  constructor(options: PipelineOptions) {
    this.store = options.store; this.executor = options.executor; this.verifier = options.verifier;
    this.git = options.git; this.github = options.github; this.now = options.now ?? (() => new Date().toISOString()); this.reviewer = options.reviewer;
  }

  private async saveGoal(goal: GoalRecord, previous: GoalRecord = goal) {
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goal.id, (current) =>
      current?.status === previous.status && current.revision === previous.revision && !current.archivedAt && !current.deletedAt,
    { ...goal, revision: goal.revision + 1 });
    if (!saved) throw new DomainError("GOAL_CHANGED", "Goal changed while the pipeline was running");
    goal.revision++;
  }
  private async effect(goalId: string, runId: string, kind: "push" | "pr" | "merge", status: "pending" | "confirmed", extra: Record<string, unknown> = {}) {
    const id = `${goalId}-${kind}`;
    const current = await this.store.read<Effect & { runId?: string }>("effects", id);
    if (current && current.runId !== runId) {
      const historyId = `${id}-${current.runId ?? "legacy"}-${randomUUID()}`;
      await this.store.write("effect-history", historyId, { ...current, historyId });
    }
    await this.store.write("effects", id, { schemaVersion: 1, id, goalId, runId, kind, status, ...extra });
  }

  private async settleRun(run: WorkflowRun, status: string, reason?: string, completed = true, preserveReason = false): Promise<void> {
    const current = await this.store.read<WorkflowRun>("runs", run.id);
    if (!current || current.goalId !== run.goalId || current.finishedAt && !preserveReason) return;
    const goal = await this.store.read<GoalRecord>("goals", run.goalId);
    if (goal?.recoveryRequest && goal.recoveryRequest.targetRunId !== run.id) return;
    const attempts = (await this.store.list<WorkflowRun>("runs")).filter(item => item.goalId === run.goalId);
    const latest = attempts.sort((left, right) => right.attempt - left.attempt)[0];
    if (latest && latest.id !== run.id) return;
    const finalStatus = goal?.status === "merged" ? "merged"
      : goal && ["paused", "canceled", "rejected", "blocked", "failed"].includes(goal.status) ? goal.status : status;
    const finalReason = !preserveReason && goal && ["paused", "canceled", "rejected", "blocked", "failed"].includes(goal.status)
      ? goal.blockedReason ?? `Goal ${goal.status}`
      : reason;
    const finishedAt = goal?.status === "paused" || !completed
      ? undefined
      : goal?.status === "merged" ? goal.mergedAt ?? this.now() : this.now();
    const next = {
      ...current,
      currentStep: run.currentStep,
      status: finalStatus,
      stopReason: finalReason,
      ...(run.agentIds ? { agentIds: [...new Set([...(current.agentIds ?? []), ...run.agentIds])] } : {}),
    };
    if (finishedAt) next.finishedAt = finishedAt;
    else delete next.finishedAt;
    await this.store.compareAndSwap<WorkflowRun>("runs", run.id,
      stored => stored?.goalId === run.goalId && (!stored.finishedAt || preserveReason),
      next);
  }

  private async assertGoalMayContinue(goalId: string, runId?: string): Promise<GoalRecord> {
    const goal = await this.store.read<GoalRecord>("goals", goalId);
    if (!goal || goal.archivedAt || goal.deletedAt || ["paused", "canceled", "rejected", "blocked", "failed", "merged"].includes(goal.status)) {
      throw new DomainError("INVALID_TRANSITION", !goal ? "Goal no longer exists" : goal.archivedAt || goal.deletedAt ? "Goal is hidden" : `Goal ${goal.status}`);
    }
    if (runId) {
      const runs = (await this.store.list<WorkflowRun>("runs")).filter(run => run.goalId === goalId);
      const latest = runs.sort((left, right) => right.attempt - left.attempt)[0];
      if (!latest || latest.id !== runId || goal.recoveryRequest && goal.recoveryRequest.targetRunId !== runId) {
        throw new DomainError("GOAL_CHANGED", "This run no longer owns the Goal recovery request");
      }
    }
    return goal;
  }

  private async settleIfStopped(run: WorkflowRun): Promise<GoalRecord | null> {
    const goal = await this.store.read<GoalRecord>("goals", run.goalId);
    if (!goal) {
      await this.settleRun(run, "canceled", "Goal no longer exists");
      return { id: run.goalId } as GoalRecord;
    }
    if (goal.archivedAt || goal.deletedAt || ["paused", "canceled", "rejected", "blocked", "failed"].includes(goal.status)) {
      const permissionBlocked = goal.status === "blocked" && /permission/i.test(goal.blockedReason ?? "");
      await this.settleRun(run, goal.status, goal.blockedReason ?? (goal.archivedAt || goal.deletedAt ? "Goal is hidden" : `Goal ${goal.status}`), !permissionBlocked);
      return goal;
    }
    return null;
  }

  private async recordFailure(run: WorkflowRun, initialGoal: GoalRecord, error: unknown): Promise<void> {
    const goal = await this.store.read<GoalRecord>("goals", initialGoal.id);
    const reason = error instanceof Error ? error.message : String(error);
    const attempts = (await this.store.list<WorkflowRun>("runs")).filter(item => item.goalId === run.goalId);
    const latest = attempts.sort((left, right) => right.attempt - left.attempt)[0];
    if (latest && latest.id !== run.id || goal?.recoveryRequest && goal.recoveryRequest.targetRunId !== run.id) return;
    const knownAgentId = reason.match(/(?:Late )?Agent ([^\s]+)/)?.[1];
    if (knownAgentId) run.agentIds = [...new Set([...(run.agentIds ?? []), knownAgentId])];
    if (goal && ["paused", "canceled", "rejected", "blocked", "failed"].includes(goal.status)) {
      const permissionBlocked = goal.status === "blocked" && /permission/i.test(goal.blockedReason ?? "");
      const uncertainStop = error instanceof DomainError && error.code === "EFFECT_UNKNOWN";
      await this.settleRun(
        run,
        goal.status,
        uncertainStop ? reason : goal.blockedReason ?? `Goal ${goal.status}`,
        !permissionBlocked && !uncertainStop,
        uncertainStop,
      );
      return;
    }
    if (goal && error instanceof DomainError && error.code === "WORKFLOW_NOT_READY") {
      try { await this.saveGoal(transitionGoal(goal, { type: "block", reason }), goal); } catch { /* Concurrent stop wins. */ }
      await this.settleRun(run, "blocked", reason);
      return;
    }
    if (goal) {
      try { await this.saveGoal(transitionGoal(goal, { type: "fail", reason }), goal); } catch { /* Concurrent stop wins. */ }
    }
    await this.settleRun(run, "failed", reason);
  }

  /**
   * Resolves the human veto window. A record without a usable deadline gets a full window
   * back, counted from now, and the window is never treated as ended while it is open: a
   * missing deadline may delay a merge, never allow an early one.
   */
  private async vetoDeadline(workspace: ProjectConfig, goal: GoalRecord): Promise<{ goal: GoalRecord; ended: boolean }> {
    const recorded = goal.mergeReadyAt ? Date.parse(goal.mergeReadyAt) : Number.NaN;
    if (!Number.isFinite(recorded)) {
      const restored: GoalRecord = { ...goal, mergeReadyAt: new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString() };
      await this.saveGoal(restored, goal);
      return { goal: restored, ended: false };
    }
    return { goal, ended: Date.parse(this.now()) >= recorded };
  }

  async resumeExisting(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (goal.archivedAt || goal.deletedAt) return { status: "hidden", runId: "" };
    const run = (await this.store.list<WorkflowRun>("runs")).filter((item) => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    if (!run) throw new DomainError("NOT_FOUND", "No run to resume");
    try {
      const execution = await this.executor.resumeRun(goal, run);
      await this.assertGoalMayContinue(goal.id, run.id);
      await this.store.write("runs", run.id, run);
      return await this.complete(workspace, goal, run, execution);
    } catch (error) {
      await this.recordFailure(run, goal, error);
      const current = await this.store.read<GoalRecord>("goals", goal.id);
      if (current?.status === "paused" || current?.status === "canceled" || current?.status === "rejected") return { status: "stopped", runId: run.id };
      if (current?.status === "blocked" || error instanceof DomainError && error.code === "WORKFLOW_NOT_READY") return { status: "blocked", runId: run.id };
      throw error;
    }
  }

  async recoverRequested(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    const request = goal.recoveryRequest;
    if (!request) return { status: "no-recovery-request", runId: "" };
    if (goal.archivedAt || goal.deletedAt) return { status: "hidden", runId: "" };
    if (["paused", "canceled", "rejected", "blocked", "merged"].includes(goal.status)) {
      return { status: "stopped", runId: request.targetRunId };
    }
    if (!request.sourceRunId) return { status: "preexecution", runId: "" };
    const source = await this.store.read<WorkflowRun>("runs", request.sourceRunId);
    if (!source || source.goalId !== goal.id) throw new DomainError("NOT_FOUND", "The recovery source run is missing or belongs to another Goal");
    if (source.status === "canceled" && !source.finishedAt && request.action !== "retry-implementation") {
      throw new DomainError("EFFECT_UNKNOWN", "The prior Agent session must be confirmed stopped before verification or delivery can start");
    }
    if (request.specHash && request.specHash !== goal.specHash || source.specHash && source.specHash !== goal.specHash) {
      throw new DomainError("INVALID_SPEC", "The recovery request, source run, and current specification do not match");
    }
    const effects = (await this.store.list<Effect & { runId?: string }>("effects")).filter(effect => effect.goalId === goal.id);
    if (effects.some(effect => effect.kind === "merge" && effect.status === "confirmed")) {
      throw new DomainError("INVALID_TRANSITION", "A confirmed merge cannot be retried");
    }
    if (effects.some(effect => effect.status === "pending" || effect.status === "unknown")) {
      throw new DomainError("EFFECT_UNKNOWN", "Reconcile every pending or unknown remote effect before recovery");
    }
    if (request.action === "retry-implementation" && effects.some(effect => effect.status === "confirmed")
      && (!source.workspaceId || !source.worktreePath)) {
      throw new DomainError("EFFECT_UNKNOWN", "The source worktree is missing while a remote effect is confirmed; do not create another branch");
    }
    const sourceCheckpoint = await this.store.read<ExecutionCheckpoint>(EXECUTION_CHECKPOINT_COLLECTION, source.id);
    if (sourceCheckpoint && (sourceCheckpoint.goalId !== goal.id
      || sourceCheckpoint.ownerWorkspaceId && source.ownerWorkspaceId && sourceCheckpoint.ownerWorkspaceId !== source.ownerWorkspaceId)) {
      throw new DomainError("EFFECT_UNKNOWN", "The source checkpoint is not attributable to this run");
    }
    if (request.action === "retry-implementation" && sourceCheckpoint?.pendingAgentLaunch) {
      if (!identifiedPendingAgentLaunch(sourceCheckpoint)) {
        throw new DomainError("EFFECT_UNKNOWN", `The source ${sourceCheckpoint.pendingAgentLaunch} Agent launch is unresolved; verify it before retrying`);
      }
    }
    if (request.action === "continue") {
      if (request.targetRunId !== source.id || source.finishedAt) {
        throw new DomainError("INVALID_TRANSITION", "Continue must target the unfinished source run");
      }
      const stage = `${source.currentStep} ${source.status} ${goal.resumeStatus ?? ""}`.toLowerCase();
      const status: GoalRecord["status"] = /verif/.test(stage) ? "verifying"
        : /review/.test(stage) ? "verifying"
          : /deliver|pull.?request|merge|pr|check/.test(stage) ? "pr-open"
            : /plan/.test(stage) ? "planning" : "running";
      await this.assertGoalMayContinueForRecovery(goal, request, status);
      const resumedGoal = await this.store.read<GoalRecord>("goals", goal.id) ?? goal;
      return status === "verifying" ? this.resumeVerification(workspace, resumedGoal)
        : status === "pr-open" ? this.resumePr(workspace, resumedGoal)
          : this.resumeExisting(workspace, resumedGoal);
    }

    let target = await this.store.read<WorkflowRun>("runs", request.targetRunId);
    const alreadyMaterialized = target !== null;
    const targetState: GoalRecord["status"] = target
      ? /verif/.test(`${target.currentStep} ${target.status}`) ? "verifying"
        : /review/.test(`${target.currentStep} ${target.status}`) ? "verifying"
          : /push|pr|check|merge/.test(`${target.currentStep} ${target.status}`) ? "pr-open"
            : request.action === "retry-implementation" ? "running" : request.action === "retry-verification" ? "verifying" : "pr-open"
      : request.action === "retry-implementation" ? "running"
        : request.action === "retry-verification" ? "verifying" : "pr-open";
    await this.assertGoalMayContinueForRecovery(goal, request, targetState);
    if (!target) {
      const priorRuns = (await this.store.list<WorkflowRun>("runs")).filter(run => run.goalId === goal.id);
      const candidate: WorkflowRun = {
        schemaVersion: 1, id: request.targetRunId, goalId: goal.id,
        attempt: Math.max(0, ...priorRuns.map(run => run.attempt)) + 1,
        status: request.action === "retry-implementation" ? "running" : request.action === "retry-verification" ? "verifying" : "pr-open",
        specHash: goal.specHash, baseSha: source.baseSha, baseBranch: source.baseBranch, headSha: source.headSha,
        worktreePath: source.worktreePath ?? sourceCheckpoint?.worktreePath,
        workspaceId: source.workspaceId ?? sourceCheckpoint?.executionWorkspaceId,
        ownerWorkspaceId: source.ownerWorkspaceId ?? sourceCheckpoint?.ownerWorkspaceId,
        agentIds: [], plan: source.plan, currentStep: request.action === "retry-implementation" ? "implement" : request.action === "retry-verification" ? "verify" : "checks",
        retryOfRunId: source.id, recoveryAction: request.action, startedAt: request.requestedAt,
        ...(request.action === "retry-delivery" && source.verificationEvidenceIds ? { verificationEvidenceIds: source.verificationEvidenceIds } : {}),
      };
      const created = await this.store.compareAndSwap<WorkflowRun>("runs", candidate.id, current => current === null, candidate);
      target = created ? candidate : await this.store.read<WorkflowRun>("runs", candidate.id);
    }
    if (!target || target.goalId !== goal.id || target.retryOfRunId !== source.id || target.recoveryAction !== request.action) {
      throw new DomainError("GOAL_CHANGED", "The deterministic recovery run ID is already owned by another attempt");
    }
    if (target.specHash !== goal.specHash || source.specHash && target.specHash !== source.specHash
      || source.baseSha && target.baseSha !== source.baseSha
      || source.baseBranch && target.baseBranch !== source.baseBranch
      || (source.worktreePath ?? sourceCheckpoint?.worktreePath) && target.worktreePath !== (source.worktreePath ?? sourceCheckpoint?.worktreePath)
      || (source.workspaceId ?? sourceCheckpoint?.executionWorkspaceId) && target.workspaceId !== (source.workspaceId ?? sourceCheckpoint?.executionWorkspaceId)
      || (source.ownerWorkspaceId ?? sourceCheckpoint?.ownerWorkspaceId) && target.ownerWorkspaceId !== (source.ownerWorkspaceId ?? sourceCheckpoint?.ownerWorkspaceId)) {
      throw new DomainError("GOAL_CHANGED", "The recovery attempt no longer matches its source specification and worktree");
    }
    const lineage: WorkflowRun[] = [];
    const seenLineage = new Set<string>([target.id]);
    let ancestorId: string | undefined = source.id;
    while (ancestorId) {
      if (seenLineage.has(ancestorId)) throw new DomainError("GOAL_CHANGED", "The recovery lineage contains a cycle");
      seenLineage.add(ancestorId);
      const ancestor: WorkflowRun | null = await this.store.read<WorkflowRun>("runs", ancestorId);
      if (!ancestor || ancestor.goalId !== goal.id || ancestor.specHash !== goal.specHash
        || ancestor.ownerWorkspaceId !== (goal.workspaceId ?? workspace.scope)) {
        throw new DomainError("GOAL_CHANGED", "The recovery lineage is missing or belongs to another Goal, specification, or owner");
      }
      lineage.push(ancestor);
      ancestorId = ancestor.retryOfRunId;
    }
    const targetCheckpoint = await this.store.read<ExecutionCheckpoint>(EXECUTION_CHECKPOINT_COLLECTION, target.id);
    if (targetCheckpoint && (targetCheckpoint.goalId !== goal.id
      || targetCheckpoint.ownerWorkspaceId !== (goal.workspaceId ?? workspace.scope)
      || targetCheckpoint.ownerWorkspaceId !== target.ownerWorkspaceId)) {
      throw new DomainError("EFFECT_UNKNOWN", "The materialized recovery checkpoint is not attributable to this Goal and owner");
    }
    if (target.finishedAt) return { status: target.status, runId: target.id };
    try {
      if (request.action === "retry-implementation") {
        if (alreadyMaterialized && target.currentStep === "launching-implementation" && !target.agentIds.length) {
          if (targetCheckpoint?.pendingAgentLaunch) {
            throw new DomainError("EFFECT_UNKNOWN", "Implementation launch was interrupted before its Agent handle was saved; verify the session and worktree before retrying");
          }
        }
        if (alreadyMaterialized && target.currentStep === "verify") {
          return this.resumeVerification(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal);
        }
        if (alreadyMaterialized && ["review", "push", "pr", "checks", "merge"].includes(target.currentStep ?? "")) {
          return target.currentStep === "review"
            ? this.resumeVerification(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal)
            : this.resumePr(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal);
        }
        if (alreadyMaterialized && target.agentIds.length) return this.resumeExisting(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal);
        const evidence = (await this.store.list<EvidenceRecord>("evidence")).filter(item => item.goalId === goal.id && item.runId === source.id);
        const failureContext = [
          `Source status: ${source.status}`,
          `Source step: ${source.currentStep}`,
          `Stop reason: ${source.stopReason ?? goal.blockedReason ?? "No reason recorded"}`,
          ...evidence.map(item => `${item.status.toUpperCase()} ${item.label}: ${item.reason ?? item.summary}`),
          `Saved plan (not verified as completed step by step): ${JSON.stringify(source.plan)}. Inspect the current worktree and failure evidence first; determine which code is already complete and preserve it.`,
        ].join("\n");
        target.currentStep = "launching-implementation";
        await this.store.write("runs", target.id, target);
        await this.assertGoalMayContinue(goal.id, target.id);
        const execution = await this.executor.retryImplementation(workspace, goal, source, target, failureContext, lineage);
        await this.store.write("runs", target.id, target);
        return this.complete(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal, target, execution);
      }
      if (request.action === "retry-verification") {
        if (alreadyMaterialized && ["review", "push", "pr", "checks", "merge"].includes(target.currentStep ?? "")) {
          return target.currentStep === "review"
            ? this.resumeVerification(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal)
            : this.resumePr(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal);
        }
        if (!target.baseSha || !target.headSha || !target.worktreePath || await this.git.headSha(target.worktreePath) !== target.headSha
          || await this.git.hasTrackedChanges(target.worktreePath)) {
          throw new DomainError("HEAD_CHANGED", "The source HEAD, base, or clean worktree no longer matches verification evidence");
        }
        if (effects.some(effect => effect.status === "confirmed")) throw new DomainError("EFFECT_UNKNOWN", "Verification retry requires reconciliation of existing delivery effects");
        target.status = "verifying";
        await this.store.write("runs", target.id, target);
        return await this.verifyAndDeliver(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal, target, "verify");
      }
      if (!target.headSha || !target.baseSha || !target.worktreePath || target.specHash !== goal.specHash
        || await this.git.headSha(target.worktreePath) !== target.headSha || await this.git.hasTrackedChanges(target.worktreePath)) {
        throw new DomainError("HEAD_CHANGED", "The current HEAD, base, or clean worktree no longer matches delivery evidence");
      }
      const push = effects.find(effect => effect.kind === "push");
      const pr = effects.find(effect => effect.kind === "pr");
      if (push?.status !== "confirmed" || push.sha !== target.headSha) {
        throw new DomainError("EFFECT_UNKNOWN", "Delivery retry requires a confirmed push of the source HEAD");
      }
      if (pr?.status === "confirmed" && (pr.sha !== target.headSha || !pr.prNumber)) {
        throw new DomainError("EFFECT_UNKNOWN", "The confirmed pull request does not carry the source HEAD");
      }
      if (pr && pr.status !== "confirmed" &&
        !(pr.status === "failed" && (pr as Effect & { reconciliation?: { result?: string } }).reconciliation?.result === "verified-absent")) {
        throw new DomainError("EFFECT_UNKNOWN", "The pull request effect is not confirmed absent; reconcile it before delivery retry");
      }
      const sourceEvidence = (await this.store.list<EvidenceRecord>("evidence")).filter(item =>
        item.goalId === goal.id && item.runId === source.id && source.verificationEvidenceIds?.includes(item.id));
      if (!target.headSha || !hasRequiredEvidence(goal, sourceEvidence, target.headSha) || !hasRsiBehavioralEvidence(goal, target, sourceEvidence)) {
        throw new DomainError("VERIFICATION_FAILED", "The source run has no complete current evidence for delivery retry");
      }
      target.verificationEvidenceIds = source.verificationEvidenceIds;
      await this.store.write("runs", target.id, target);
      return this.resumePr(workspace, await this.store.read<GoalRecord>("goals", goal.id) ?? goal);
    } catch (error) {
      if (request.action === "retry-implementation" && error instanceof DomainError && error.code === "EFFECT_UNKNOWN") {
        await this.settleRun(target, "unknown", error.message, false, true);
      } else {
        await this.recordFailure(target, goal, error);
      }
      throw error;
    }
  }

  private async assertGoalMayContinueForRecovery(goal: GoalRecord, request: NonNullable<GoalRecord["recoveryRequest"]>, status: GoalRecord["status"]): Promise<void> {
    const current = await this.store.read<GoalRecord>("goals", goal.id);
    if (!current || current.archivedAt || current.deletedAt || current.recoveryRequest?.id !== request.id
      || current.recoveryRequest.targetRunId !== request.targetRunId || current.revision !== goal.revision
      || ["paused", "canceled", "rejected", "blocked", "merged"].includes(current.status)) {
      throw new DomainError("GOAL_CHANGED", "The Goal recovery request changed before execution");
    }
    const next: GoalRecord = { ...current, status, revision: current.revision + 1 };
    if (current.status === "paused") {
      delete next.pausedAt;
      delete next.resumeStatus;
    }
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goal.id, stored =>
      stored?.revision === current.revision && stored.recoveryRequest?.id === request.id
        && stored.recoveryRequest.targetRunId === request.targetRunId,
    next);
    if (!saved) throw new DomainError("GOAL_CHANGED", "The Goal recovery request changed before execution");
  }

  /**
   * Continues a run whose verification was interrupted. The commit that was already reviewed
   * is kept: the delivery resumes at the verification and never rewrites the worktree.
   */
  async resumeVerification(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    const run = (await this.store.list<WorkflowRun>("runs"))
      .filter(item => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    try {
      return await this.resumeVerificationInternal(workspace, goal);
    } catch (error) {
      if (!run) throw error;
      await this.recordFailure(run, goal, error);
      const current = await this.store.read<GoalRecord>("goals", goal.id);
      if (current?.status === "paused" || current?.status === "canceled" || current?.status === "rejected") return { status: "stopped", runId: run.id };
      throw error;
    }
  }

  private async resumeVerificationInternal(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (goal.archivedAt || goal.deletedAt) return { status: "hidden", runId: "" };
    if (goal.status !== "verifying") return { status: goal.status, runId: "" };
    const run = (await this.store.list<WorkflowRun>("runs")).filter((item) => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    if (!run) throw new DomainError("NOT_FOUND", "No run to resume");
    await this.assertGoalMayContinue(goal.id, run.id);
    if (!run.baseSha || !run.headSha || !run.worktreePath) throw new DomainError("EFFECT_UNKNOWN", "Run has no verification commit or baseline to resume");
    const outbound = (await this.store.list<Effect>("effects")).some(effect => effect.goalId === goal.id);
    if (outbound || await this.git.headSha(run.worktreePath) !== run.headSha || await this.git.hasTrackedChanges(run.worktreePath)) {
      const reason = outbound ? "Inspect the recorded external delivery before resuming verification" : `Restore the tracked worktree to ${run.headSha} before resuming verification`;
      await this.saveGoal(transitionGoal(goal, { type: "block", reason }), goal);
      await this.settleRun(run, "blocked", reason);
      return { status: "blocked", runId: run.id };
    }
    return this.verifyAndDeliver(workspace, goal, run, "verify");
  }

  async resumePr(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    const run = (await this.store.list<WorkflowRun>("runs"))
      .filter(item => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    try {
      return await this.resumePrInternal(workspace, goal);
    } catch (error) {
      if (!run) throw error;
      await this.recordFailure(run, goal, error);
      const current = await this.store.read<GoalRecord>("goals", goal.id);
      if (current?.status === "paused" || current?.status === "canceled" || current?.status === "rejected") return { status: "stopped", runId: run.id };
      throw error;
    }
  }

  private async resumePrInternal(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    let goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (goal.archivedAt || goal.deletedAt) return { status: "hidden", runId: "" };
    if (!["pr-open", "reviewing"].includes(goal.status)) return { status: goal.status, runId: "" };
    const runs = (await this.store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goal.id).sort((a, b) => b.attempt - a.attempt);
    const run = runs[0];
    if (!run?.headSha || !run.worktreePath) throw new DomainError("EFFECT_UNKNOWN", "PR run state is incomplete");
    workspace = { ...workspace, baseBranch: run.baseBranch ?? workspace.baseBranch };
    if (run.specHash !== goal.specHash || await this.git.headSha(run.worktreePath) !== run.headSha
      || await this.git.hasTrackedChanges(run.worktreePath)) {
      throw new DomainError("HEAD_CHANGED", "The PR worktree HEAD, cleanliness, or specification no longer matches the reviewed evidence");
    }
    if (!run.baseSha) {
      const reason = "The reviewed baseline is missing. Inspect the open PR and verify its changed paths before delivery.";
      await this.saveGoal(transitionGoal(goal, { type: "block", reason }), goal);
      await this.settleRun(run, "blocked", reason);
      return { status: "blocked", runId: run.id };
    }
    const verificationIds = run.verificationEvidenceIds && new Set(run.verificationEvidenceIds);
    const evidenceRunId = run.recoveryAction === "retry-delivery" ? run.retryOfRunId ?? run.id : run.id;
    const evidence = (await this.store.list<EvidenceRecord>("evidence")).filter(item =>
      item.runId === evidenceRunId && item.goalId === goal.id && (!verificationIds || verificationIds.has(item.id)));
    if (!hasRequiredEvidence(goal, evidence, run.headSha) || !hasRsiBehavioralEvidence(goal, run, evidence)) {
      const reason = `Missing criterion evidence for ${run.headSha}. Inspect the open PR and repeat acceptance before delivery.`;
      await this.saveGoal(transitionGoal(goal, { type: "block", reason }), goal);
      await this.settleRun(run, "blocked", reason);
      return { status: "blocked", runId: run.id };
    }
    const assertPrTree = async (requireConfirmedPr = false) => {
      const latestGoal = await this.assertGoalMayContinue(goal.id, run.id);
      await assertWorkflowBranchReviewComplete({ store: this.store, workspace, goal: latestGoal, run });
      const latestRun = await this.store.read<WorkflowRun>("runs", run.id);
      if (latestGoal.specHash !== run.specHash) {
        throw new DomainError("GOAL_CHANGED", "The Goal specification changed after this run recorded its evidence");
      }
      if (!latestRun || latestRun.goalId !== goal.id || latestRun.specHash !== run.specHash
        || latestRun.headSha !== run.headSha || latestRun.baseSha !== run.baseSha
        || latestRun.worktreePath !== run.worktreePath || latestRun.ownerWorkspaceId !== run.ownerWorkspaceId
        || JSON.stringify(latestRun.verificationEvidenceIds) !== JSON.stringify(run.verificationEvidenceIds)
        || await this.git.headSha(run.worktreePath!) !== run.headSha
        || await this.git.hasTrackedChanges(run.worktreePath!)) {
        throw new DomainError("HEAD_CHANGED", "The PR worktree or run binding changed after its evidence was recorded");
      }
      const currentEvidence = (await this.store.list<EvidenceRecord>("evidence")).filter(item =>
        item.goalId === goal.id && item.runId === evidenceRunId
        && (!verificationIds || verificationIds.has(item.id)));
      if (!hasRequiredEvidence(latestGoal, currentEvidence, run.headSha)
        || !hasRsiBehavioralEvidence(latestGoal, run, currentEvidence)
        || !currentEvidence.some(item => item.goalId === goal.id && item.runId === evidenceRunId
          && item.kind === "review" && item.status === "passed" && item.observedSha === run.headSha)
        || verificationIds && !hasCompleteDeliveryEvidenceBinding(currentEvidence, verificationIds, goal.id, evidenceRunId, run.headSha)) {
        throw new DomainError("VERIFICATION_FAILED", "The PR evidence binding or a required verification result changed after CI");
      }
      const currentPr = await this.store.read<Effect>("effects", `${goal.id}-pr`);
      const currentPush = await this.store.read<Effect>("effects", `${goal.id}-push`);
      const prBindingValid = requireConfirmedPr
        ? currentPr?.status === "confirmed" && currentPr.prNumber === effect?.prNumber
        : Boolean(currentPr && ["pending", "confirmed"].includes(currentPr.status));
      if (!prBindingValid || currentPr?.sha !== run.headSha
        || currentPush?.status !== "confirmed" || currentPush.sha !== run.headSha) {
        throw new DomainError("EFFECT_UNKNOWN", "The confirmed PR or push binding changed after CI");
      }
    };
    if (verificationIds && !hasCompleteDeliveryEvidenceBinding(evidence, verificationIds, goal.id, evidenceRunId, run.headSha)) {
      throw new DomainError("VERIFICATION_FAILED", "The verification evidence recorded for this commit is incomplete");
    }
    let effect = await this.store.read<Effect>("effects", `${goal.id}-pr`);
    if (effect?.status !== "confirmed" || !effect.prNumber) {
      const push = await this.store.read<Effect>("effects", `${goal.id}-push`);
      // The push of the reviewed commit has to be confirmed: without it there is nothing to
      // open a pull request for. A pull request that was never opened is opened here, and one
      // that exists is reused — `createPr` never opens a second one for the same branch.
      if (push?.status !== "confirmed" || push.sha !== run.headSha) throw new DomainError("EFFECT_UNKNOWN", "Reconcile the PR and the push of the reviewed commit before resuming");
      const branch = `goal/${goal.id}`;
      // The pending intent names the branch and the reviewed commit, so a recovery finds this
      // pull request again instead of opening a second one.
      await this.effect(goal.id, run.id, "pr", "pending", { branch, sha: run.headSha });
      // The branch on the remote has to carry the reviewed commit before a pull request is opened.
      const remoteHead = await this.git.remoteHead(branch, run.worktreePath);
      if (remoteHead !== run.headSha) throw new DomainError("HEAD_CHANGED", "The remote branch does not carry the reviewed commit");
      await assertPrTree();
      const pr = await this.github.createPr({ workspace, goal, run, evidence, branch, headSha: run.headSha });
      if (pr.headSha !== run.headSha) throw new DomainError("HEAD_CHANGED", "The pull request does not carry the reviewed commit");
      await this.effect(goal.id, run.id, "pr", "confirmed", { branch, sha: pr.headSha, prNumber: pr.number });
      effect = await this.store.read<Effect>("effects", `${goal.id}-pr`);
      const updatedGoal = transitionGoal(goal, { type: "set", status: "pr-open" });
      updatedGoal.mergeReadyAt = new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString();
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
    }
    if (!effect?.prNumber) throw new DomainError("EFFECT_UNKNOWN", "PR number is missing");
    const deadline = await this.vetoDeadline(workspace, goal);
    goal = deadline.goal;
    const remoteHeadSha = await this.git.remoteHead(`goal/${goal.id}`, run.worktreePath);
    // Risk is judged on the committed change that was reviewed. Files the verification run
    // produced afterwards — an evidence artifact, for instance — are not part of the delivery.
    const changedPaths = await this.git.diffPaths(run.baseSha, run.headSha, run.worktreePath);
    const decision = evaluateMerge({ workspace, goal, changedPaths, evidence, reviewedSha: run.headSha, remoteHeadSha, vetoWindowEnded: deadline.ended, humanStopped: goal.humanStopped });
    if (!decision.allowed) return { status: "awaiting-human", runId: run.id };
    await assertPrTree();
    const checks = await this.github.waitForChecks({ workspace, prNumber: effect.prNumber, headSha: run.headSha });
    if (await this.settleIfStopped(run)) return { status: "stopped", runId: run.id };
    if (checks.outcome === "passed") await assertPrTree(true);
    if (checks.outcome === "failed") {
      const failedGoal = transitionGoal(goal, { type: "fail", reason: "Required CI checks failed" });
      await this.saveGoal(failedGoal, goal);
      await this.settleRun(run, "failed", "Required CI checks failed");
      return { status: "checks-failed", runId: run.id };
    }
    if (checks.outcome === "pending") {
      // The checks are still queued. The pull request stays open and the goal stays active,
      // so the delivery is retried on the same pull request once they report.
      run.currentStep = "checks";
      await this.store.write("runs", run.id, run);
      return { status: "checks-pending", runId: run.id };
    }
    const updatedGoal = transitionGoal(goal, { type: "set", status: "merging" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    await this.assertGoalMayContinue(goal.id, run.id);
    await this.effect(goal.id, run.id, "merge", "pending", { prNumber: effect.prNumber, sha: run.headSha });
    await assertPrTree(true);
    const merged = await this.github.merge({ workspace, prNumber: effect.prNumber, reviewedSha: run.headSha, remoteHeadSha, mergeMethod: workspace.mergeMethod });
    await this.effect(goal.id, run.id, "merge", "confirmed", { prNumber: effect.prNumber, sha: merged.mergedSha });
    const mergedGoal = transitionGoal(goal, { type: "merge", sha: merged.mergedSha });
    mergedGoal.mergedAt = merged.mergedAt;
    await this.saveGoal(mergedGoal, goal);
    goal = mergedGoal;
    run.status = "merged"; run.finishedAt = merged.mergedAt; run.currentStep = "done";
    await this.store.write("runs", run.id, run);
    return { status: "merged", runId: run.id };
  }

  async run(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    let goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (goal.archivedAt || goal.deletedAt) return { status: "hidden", runId: "" };
    if (workspace.automationMode === "observe") {
      const observed = transitionGoal(goal, { type: "block", reason: "Observe mode: no code changes are created" });
      await this.saveGoal(observed, goal);
      return { status: "observe", runId: "" };
    }
    const prior = (await this.store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goal.id);
    const run: WorkflowRun = {
      schemaVersion: 1,
      id: `run_${randomUUID()}`,
      goalId: goal.id,
      attempt: prior.length + 1,
      status: "running",
      agentIds: [],
      plan: [],
      currentStep: "planning",
      startedAt: this.now(),
      specHash: goal.specHash,
      ownerWorkspaceId: workspace.scope,
    };
    await this.store.write("runs", run.id, run);

    try {
      const updatedGoal = transitionGoal(goal, { type: "start" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      const execution = await this.executor.startRun(workspace, goal, run);
      await this.store.write("runs", run.id, run);
      return await this.complete(workspace, goal, run, execution);
    } catch (error) {
      await this.recordFailure(run, goal, error);
      const current = await this.store.read<GoalRecord>("goals", goal.id);
      if (current?.status === "paused" || current?.status === "canceled" || current?.status === "rejected") return { status: "stopped", runId: run.id };
      if (error instanceof DomainError && error.code === "WORKFLOW_NOT_READY") return { status: "blocked", runId: run.id };
      throw error;
    }
  }

  private async complete(workspace: ProjectConfig, initialGoal: GoalRecord, run: WorkflowRun, execution: Awaited<ReturnType<PaseoExecutor["startRun"]>>): Promise<{ status: string; runId: string }> {
    let goal = initialGoal;
    if (execution.status !== "idle") {
      const updatedGoal = transitionGoal(goal, { type: execution.status === "permission" ? "block" : "fail", reason: execution.status === "permission" ? "Agent permission request requires a person" : execution.error });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      await this.settleRun(run, execution.status === "permission" ? "blocked" : "failed",
        execution.status === "permission" ? "Agent permission request requires a person" : execution.error,
        execution.status !== "permission");
      return { status: execution.status, runId: run.id };
    }
    run.status = "verifying"; run.currentStep = "verify"; run.usage = execution.usage;
    const updatedGoal = transitionGoal(goal, { type: "set", status: "verifying" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    return this.verifyAndDeliver(workspace, goal, run, "prepare");
  }

  /**
   * Runs the delivery from the given step: prepare the commit, verify it, review it, push it,
   * open the pull request and merge it once every gate allows it.
   */
  private async verifyAndDeliver(workspace: ProjectConfig, initialGoal: GoalRecord, run: WorkflowRun, start: ResumePoint): Promise<{ status: string; runId: string }> {
    workspace = { ...workspace, baseBranch: run.baseBranch ?? workspace.baseBranch };
    let goal = initialGoal;
    let updatedGoal: GoalRecord;
    const cwd = run.worktreePath;
    if (!cwd) throw new DomainError("VERIFICATION_FAILED", "Execution returned no worktree path");
    const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
    if (goal.kind === "rsi" && criteria.some(isRequiredRsiBehavioralCheck) && !run.baseSha) {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "RSI Red or Break requires a recorded baseline commit" });
      await this.saveGoal(updatedGoal, goal);
      await this.settleRun(run, "failed", "RSI Red or Break requires a recorded baseline commit");
      return { status: "verification-failed", runId: run.id };
    }
    const baseSha = run.baseSha ?? await this.git.headSha(cwd);
    let changedPaths: string[] = [];

    if (start === "prepare") {
      await this.assertGoalMayContinue(goal.id, run.id);
      await appendWorkflowBranchReceipt({ store: this.store, workspace, goal, run });
      const headSha = await this.git.headSha(cwd);
      const changed = await this.git.changedPaths(baseSha, cwd);
      if (!changed.length && headSha === baseSha) {
        updatedGoal = transitionGoal(goal, { type: "fail", reason: "No changes produced" });
        await this.saveGoal(updatedGoal, goal);
        goal = updatedGoal;
        await this.settleRun(run, "failed", "No changes produced");
        return { status: "no-changes", runId: run.id };
      }
      let prepared: { branch: string; headSha: string; changedPaths: string[] };
      try {
        await this.assertGoalMayContinue(goal.id, run.id);
        prepared = await this.git.prepareBranch({ goal, run, baseSha, message: `feat: ${goal.spec?.title ?? goal.id}\n\nGoal: ${goal.id}\nSpec: ${goal.specHash}\nEvidence is recorded against this HEAD in the goal-agent state store and PR body.` });
      } catch (error) {
        if (error instanceof DomainError && error.message === NO_CHANGES) {
          updatedGoal = transitionGoal(goal, { type: "fail", reason: "No changes produced" });
          await this.saveGoal(updatedGoal, goal);
          goal = updatedGoal;
          await this.settleRun(run, "failed", "No changes produced");
          return { status: "no-changes", runId: run.id };
        }
        throw error;
      }
      // The delivered commit is the reviewed commit from here on: the run keeps this SHA so
      // the review, the pull request and the merge all name the same change.
      run.headSha = prepared.headSha;
      run.baseSha = baseSha;
      changedPaths = prepared.changedPaths;
      run.currentStep = "verify";
      await this.store.write("runs", run.id, run);
    } else {
      changedPaths = await this.git.diffPaths(baseSha, run.headSha as string, cwd);
    }

    const currentBeforeReview = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforeReview && ["paused", "canceled", "rejected"].includes(currentBeforeReview.status)) {
      await this.settleRun(run, currentBeforeReview.status, currentBeforeReview.blockedReason ?? `Goal ${currentBeforeReview.status}`);
      return { status: "stopped", runId: run.id };
    }
    const reviewCriteria = criteria.filter((item) => item.kind === "independent_review");
    await this.assertGoalMayContinue(goal.id, run.id);
    let reviewOutput: string | undefined;
    const assertVerifiedTree = async () => {
      if (await this.git.headSha(cwd) !== run.headSha || await this.git.hasTrackedChanges(cwd)) {
        throw new DomainError("VERIFICATION_FAILED", `Tracked worktree content changed while verifying ${run.headSha}`);
      }
    };
    const evidence = await this.verifier.verify({
      run, criteria, cwd, goalKind: goal.kind, assertVerifiedTree,
      reviewer: this.reviewer ? async () => {
        run.currentStep = "review";
        reviewOutput = await (this.reviewer as Reviewer)({ goal, run, cwd, criteria });
        return reviewOutput;
      } : undefined,
    });
    for (const item of evidence) await this.store.write("evidence", item.id, item);
    run.verificationEvidenceIds = evidence.map((item) => item.id);
    await this.store.write("runs", run.id, run);
    if (evidence.some((item) => item.required && item.status !== "passed") || !hasRequiredEvidence(goal, evidence, run.headSha!)
      || !hasRsiBehavioralEvidence(goal, run, evidence)) {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "Required verification failed or was not run" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      await this.settleRun(run, "failed", "Required verification failed or was not run");
      return { status: "verification-failed", runId: run.id };
    }
    updatedGoal = transitionGoal(goal, { type: "set", status: "reviewing" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    if (reviewCriteria.length) {
      // The reviewer answered per criterion. Its overall verdict is mandatory before the
      // delivery continues, also when the only criterion that asked for a review was optional.
      const verdict = reviewOutput ? evaluateReview(reviewOutput, reviewCriteria).effectiveVerdict : "FAIL";
      if (verdict !== "PASS") {
        updatedGoal = transitionGoal(goal, { type: "fail", reason: "Independent review did not pass" });
        await this.saveGoal(updatedGoal, goal);
        goal = updatedGoal;
        await this.settleRun(run, "failed", "Independent review did not pass");
        return { status: "review-failed", runId: run.id };
      }
    } else {
      // No criterion asks for an independent review, so the reviewer answers for the change
      // as a whole and its verdict is the recorded review of this HEAD.
      run.currentStep = "review";
      const reviewEvidence = await this.overallReview(goal, run, cwd);
      await this.store.write("evidence", reviewEvidence.id, reviewEvidence);
      run.verificationEvidenceIds = [...(run.verificationEvidenceIds ?? []), reviewEvidence.id];
      await this.store.write("runs", run.id, run);
      evidence.push(reviewEvidence);
      if (reviewEvidence.status !== "passed") {
        updatedGoal = transitionGoal(goal, { type: "fail", reason: "Independent review did not pass" });
        await this.saveGoal(updatedGoal, goal);
        goal = updatedGoal;
        await this.settleRun(run, "failed", "Independent review did not pass");
        return { status: "review-failed", runId: run.id };
      }
    }
    const currentBeforePush = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforePush && ["paused", "canceled", "rejected"].includes(currentBeforePush.status)) {
      await this.settleRun(run, currentBeforePush.status, currentBeforePush.blockedReason ?? `Goal ${currentBeforePush.status}`);
      return { status: "stopped", runId: run.id };
    }
    await this.assertGoalMayContinue(goal.id, run.id);
    await assertVerifiedTree();
    await markWorkflowBranchReviewed({ store: this.store, workspace, goal, run });
    run.currentStep = "push";
    await this.store.write("runs", run.id, run);
    const branch = `goal/${goal.id}`;
    const previousPush = await this.store.read<Effect & { runId?: string }>("effects", `${goal.id}-push`);
    if (previousPush?.status === "confirmed" && previousPush.runId !== run.id && previousPush.sha !== run.headSha) {
      const remote = await this.git.remoteHead(branch, cwd);
      if (remote !== previousPush.sha) {
        throw new DomainError("HEAD_CHANGED", "The remote branch no longer matches the previously confirmed push; inspect it before updating the branch");
      }
    }
    // The pending push records the SHA that is expected on the remote, so a recovery can tell
    // a confirmed push from a branch that carries something else.
    await this.effect(goal.id, run.id, "push", "pending", { branch, sha: run.headSha });
    await this.assertGoalMayContinue(goal.id, run.id);
    await assertVerifiedTree();
    const pushed = await this.git.push({ goal, run, branch, sha: run.headSha });
    if (pushed.headSha !== run.headSha) throw new DomainError("HEAD_CHANGED", "Remote HEAD changed after review");
    await this.effect(goal.id, run.id, "push", "confirmed", { branch, sha: pushed.headSha });
    const currentBeforePr = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforePr && ["paused", "canceled", "rejected"].includes(currentBeforePr.status)) {
      await this.settleRun(run, currentBeforePr.status, `${currentBeforePr.blockedReason ?? `Goal ${currentBeforePr.status}`}; pending push remains recorded for reconciliation`);
      return { status: "stopped", runId: run.id };
    }
    run.currentStep = "pr";
    await this.store.write("runs", run.id, run);
    // The pending intent names the branch and the reviewed commit, so a recovery finds this
    // pull request again instead of opening a second one.
    await this.effect(goal.id, run.id, "pr", "pending", { branch, sha: run.headSha });
    // The branch on the remote has to carry the reviewed commit before a pull request is opened.
    const remoteHead = await this.git.remoteHead(branch, cwd);
    if (remoteHead !== run.headSha) throw new DomainError("HEAD_CHANGED", "The remote branch does not carry the reviewed commit");
    await this.assertGoalMayContinue(goal.id, run.id);
    await assertVerifiedTree();
    const pr = await this.github.createPr({ workspace, goal, run, evidence, branch, headSha: run.headSha });
    if (pr.headSha !== run.headSha) throw new DomainError("HEAD_CHANGED", "The pull request does not carry the reviewed commit");
    await this.effect(goal.id, run.id, "pr", "confirmed", { branch, sha: pr.headSha, prNumber: pr.number });
    updatedGoal = transitionGoal(goal, { type: "set", status: "pr-open" });
    updatedGoal.mergeReadyAt = new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString();
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    run.status = "pr-open"; run.currentStep = "checks";
    await this.store.write("runs", run.id, run);
    const deadline = await this.vetoDeadline(workspace, goal);
    goal = deadline.goal;
    const remoteHeadSha = await this.git.remoteHead(branch, cwd);
    const decision = evaluateMerge({ workspace, goal, changedPaths, evidence, reviewedSha: run.headSha, remoteHeadSha, vetoWindowEnded: deadline.ended, humanStopped: goal.humanStopped });
    await this.store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: this.now(), actor: "goal-agent", action: "merge.evaluate", goalId: goal.id, result: decision.allowed ? "allowed" : "blocked", details: { reason: decision.reason } });
    if (!decision.allowed) return { status: "awaiting-human", runId: run.id };
    const checks = await this.github.waitForChecks({ workspace, prNumber: pr.number, headSha: run.headSha });
    if (await this.settleIfStopped(run)) return { status: "stopped", runId: run.id };
    if (checks.outcome === "failed") {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "Required CI checks failed" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      await this.settleRun(run, "failed", "Required CI checks failed");
      return { status: "checks-failed", runId: run.id };
    }
    if (checks.outcome === "pending") {
      // The checks are still queued. The pull request stays open and the goal stays active,
      // so the delivery is retried on the same pull request once they report.
      run.currentStep = "checks";
      await this.store.write("runs", run.id, run);
      return { status: "checks-pending", runId: run.id };
    }
    updatedGoal = transitionGoal(goal, { type: "set", status: "merging" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    await this.assertGoalMayContinue(goal.id, run.id);
    await this.effect(goal.id, run.id, "merge", "pending", { prNumber: pr.number, sha: run.headSha });
    await this.assertGoalMayContinue(goal.id, run.id);
    await assertVerifiedTree();
    const merged = await this.github.merge({ workspace, prNumber: pr.number, reviewedSha: run.headSha, remoteHeadSha, mergeMethod: workspace.mergeMethod });
    await this.effect(goal.id, run.id, "merge", "confirmed", { prNumber: pr.number, sha: merged.mergedSha });
    const mergedGoal = transitionGoal(goal, { type: "merge", sha: merged.mergedSha });
    mergedGoal.mergedAt = merged.mergedAt;
    await this.saveGoal(mergedGoal, goal);
    goal = mergedGoal;
    run.status = "merged"; run.finishedAt = merged.mergedAt; run.currentStep = "done";
    await this.store.write("runs", run.id, run);
    return { status: "merged", runId: run.id };
  }

  /** The review of the change as a whole, used when no criterion asks for an independent review. */
  private async overallReview(goal: GoalRecord, run: WorkflowRun, cwd: string): Promise<EvidenceRecord> {
    const base: Omit<EvidenceRecord, "status"> = {
      schemaVersion: 1, id: randomUUID(), goalId: goal.id, runId: run.id, kind: "review",
      label: "Independent review", required: true, observedSha: run.headSha, createdAt: this.now(), summary: "",
    };
    if (!this.reviewer) return { ...base, status: "not_run", summary: "No independent reviewer configured", reason: "Reviewer unavailable" };
    try {
      const result = await this.reviewer({ goal, run, cwd, criteria: [] });
      const verdict = result.match(/^\s*(PASS|FAIL|BLOCKED)\b/)?.[1]?.toUpperCase();
      return { ...base, status: verdict === "PASS" ? "passed" : "failed", summary: result.slice(-4000), reason: verdict ? undefined : "Unparseable independent review" };
    } catch (error) {
      return { ...base, status: "failed", summary: String(error) };
    }
  }
}
