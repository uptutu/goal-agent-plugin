import { createHash } from "node:crypto";
import {
  GoalRecordSchema,
  WorkflowRunSchema,
  type GoalRecord,
  type GoalRecoveryAction,
  type GoalRecoveryRequest,
  type WorkflowRun,
} from "../../shared/model";
import { canContinueGoal, canRetryGoal, type GoalRecoveryRunFacts } from "../../shared/goal-recovery";
import { DomainError } from "../errors";
import { allowsAutomaticRepair } from "../execution/failure";
import { StateStore } from "../state/store";
import { deliveryEvidenceRun, hasConfirmedDeliveryRecoverySource } from "./recovery-eligibility";

export type GoalRecoveryInput = {
  workspaceId: string;
  goalId: string;
  action: GoalRecoveryAction;
  requestId: string;
  sourceRunId?: string;
};

export type GoalRecoveryServiceOptions = {
  store: StateStore;
  now?: () => string;
};

type ExecutionLock = {
  executionId: string;
  goalId: string;
  step: string;
  leaseExpiresAt: string;
  status: "pending" | "confirmed" | "failed" | "unknown";
};

type ExternalEffect = {
  goalId: string;
  kind: "push" | "pr" | "merge";
  status: "pending" | "confirmed" | "unknown" | "failed";
  branch?: string;
  prNumber?: number;
  sha?: string;
  reconciliation?: { result?: string };
};

const runFacts = (run?: WorkflowRun | null): GoalRecoveryRunFacts | null => run
  ? {
    id: run.id,
    status: run.status,
    finishedAt: run.finishedAt ?? null,
    headSha: run.headSha ?? null,
    specHash: run.specHash ?? null,
    currentStep: run.currentStep ?? null,
    worktreePath: run.worktreePath ?? null,
    recoveryDeliveryAvailable: null,
  }
  : null;

/**
 * Accepts a recovery request for a stopped Goal.
 *
 * The service writes the durable intent and moves the Goal to the stage the request needs. It
 * never creates the attempt: the execution pipeline reads the recorded intent and starts the
 * work, so a crash between the two never loses the request.
 */
export class GoalRecoveryService {
  private store: StateStore;
  private now: () => string;

  constructor({ store, now = () => new Date().toISOString() }: GoalRecoveryServiceOptions) {
    this.store = store;
    this.now = now;
  }

  async assertRequestCanBeReconciled(input: GoalRecoveryInput): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.requestId)) {
      throw new DomainError("INVALID_INPUT", "Recovery request id must be a safe key");
    }
    const rawGoal = await this.store.read<GoalRecord>("goals", input.goalId);
    if (!rawGoal || rawGoal.workspaceId !== input.workspaceId) {
      throw new DomainError("NOT_FOUND", `Goal not found: ${input.goalId}`);
    }
    const goal = GoalRecordSchema.parse(rawGoal);
    if (goal.archivedAt || goal.deletedAt) throw new DomainError("NOT_FOUND", `Goal not found: ${input.goalId}`);
    const existing = goal.recoveryRequest;
    const sameRequest = this.matchingRequest(input, existing);
    const latestRun = await this.latestRun(goal.id);
    if (sameRequest && !this.isUnfinishedDeliveryFailure(goal, sameRequest, latestRun)) return false;
    if (existing && !sameRequest && !(await this.intentConsumed(goal, existing))) {
      throw new DomainError("GOAL_CHANGED", "A recovery request is already pending for this goal");
    }
    await this.assertNoPendingExecution(goal.id);
    if (!sameRequest && input.sourceRunId && input.sourceRunId !== latestRun?.id) {
      throw new DomainError("GOAL_CHANGED", "The source run is no longer the latest run for this goal");
    }
    const facts = runFacts(latestRun);
    const decision = input.action === "continue"
      ? canContinueGoal(goal, facts)
      : canRetryGoal(goal, "retry-implementation", facts);
    if (!decision.ok) throw new DomainError("INVALID_TRANSITION", decision.reason ?? "The goal cannot be recovered");
    return true;
  }

  async request(input: GoalRecoveryInput): Promise<GoalRecord> {
    return this.requestRecovery(input);
  }

  async requestAutomaticRepair(workspaceId: string, goalId: string, sourceRunId: string): Promise<GoalRecord> {
    const requestId = `automatic_${createHash("sha256").update(sourceRunId).digest("hex")}`;
    return this.requestRecovery({ workspaceId, goalId, sourceRunId, requestId, action: "retry-implementation" }, true);
  }

  private async requestRecovery(input: GoalRecoveryInput, automaticRepair = false): Promise<GoalRecord> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.requestId)) {
      throw new DomainError("INVALID_INPUT", "Recovery request id must be a safe key");
    }
    const rawGoal = await this.store.read<GoalRecord>("goals", input.goalId);
    if (!rawGoal || rawGoal.workspaceId !== input.workspaceId) {
      throw new DomainError("NOT_FOUND", `Goal not found: ${input.goalId}`);
    }
    const goal = GoalRecordSchema.parse(rawGoal);
    if (goal.archivedAt || goal.deletedAt) throw new DomainError("NOT_FOUND", `Goal not found: ${input.goalId}`);

    const existing = goal.recoveryRequest;
    const sameRequest = this.matchingRequest(input, existing);
    const latestRun = await this.latestRun(goal.id);
    if (automaticRepair && (goal.status !== "failed" || goal.automaticRepairSourceRunId || !allowsAutomaticRepair(goal)
      || !latestRun?.failureDiagnosis?.repairCandidate || latestRun.status !== "failed" || !latestRun.finishedAt
      || latestRun.ownerWorkspaceId !== input.workspaceId || latestRun.automaticRepair)) {
      throw new DomainError("INVALID_TRANSITION", "The Goal is not eligible for an automatic repair");
    }
    if (sameRequest && !this.isUnfinishedDeliveryFailure(goal, sameRequest, latestRun)) {
      await this.auditRequest(goal, sameRequest);
      return goal;
    }
    if (existing && !sameRequest && !(await this.intentConsumed(goal, existing))) {
      throw new DomainError("GOAL_CHANGED", "A recovery request is already pending for this goal");
    }

    if (!sameRequest && input.sourceRunId && input.sourceRunId !== latestRun?.id) {
      throw new DomainError("GOAL_CHANGED", "The source run is no longer the latest run for this goal");
    }
    await this.assertNoPendingExecution(goal.id);
    const effects = await this.effects(goal.id);
    if (automaticRepair && effects.length) {
      throw new DomainError("EFFECT_UNKNOWN", "Automatic repair requires a failure before any delivery effect");
    }
    this.assertNoAmbiguousEffects(effects);
    this.assertNoConfirmedMerge(goal, effects);
    const facts = runFacts(latestRun);
    if (facts && input.action === "retry-delivery") {
      facts.recoveryDeliveryAvailable = await this.deliveryRecoveryAvailable(goal, latestRun!, effects);
    }
    this.assertActionAllowed(goal, input.action, latestRun, facts);

    const sourceRunId = input.sourceRunId ?? latestRun?.id;
    const request: GoalRecoveryRequest = sameRequest ?? {
      id: input.requestId,
      action: input.action,
      ...(sourceRunId ? { sourceRunId } : {}),
      targetRunId: this.targetRunId(goal, input.requestId, input.action, latestRun),
      requestedAt: this.now(),
      ...(goal.specHash ? { specHash: goal.specHash } : {}),
      ...(automaticRepair ? { automaticRepair: true } : {}),
    };
    const next: GoalRecord = {
      ...goal,
      revision: goal.revision + 1,
      status: this.scheduledStatus(goal, input.action, latestRun),
      recoveryRequest: request,
      ...(automaticRepair ? { automaticRepairSourceRunId: input.sourceRunId } : {}),
    };
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goal.id, current =>
      current !== null && current.workspaceId === input.workspaceId &&
      (current.revision ?? 0) === goal.revision &&
      current.status === goal.status &&
      current.archivedAt === goal.archivedAt &&
      current.deletedAt === goal.deletedAt &&
      JSON.stringify(current) === JSON.stringify(rawGoal), next);
    if (!saved) {
      const latest = await this.store.read<GoalRecord>("goals", goal.id);
      const parsed = latest ? GoalRecordSchema.parse(latest) : undefined;
      if (parsed?.workspaceId === input.workspaceId && parsed.recoveryRequest?.id === input.requestId &&
        parsed.recoveryRequest.action === input.action &&
        (!sameRequest || parsed.status === next.status) &&
        (!input.sourceRunId || parsed.recoveryRequest.sourceRunId === input.sourceRunId)) {
        await this.auditRequest(parsed, parsed.recoveryRequest);
        return parsed;
      }
      throw new DomainError("GOAL_CHANGED", "Goal changed before the recovery request was saved");
    }
    await this.auditRequest(next, request);
    return next;
  }

  private matchingRequest(input: GoalRecoveryInput, request?: GoalRecoveryRequest): GoalRecoveryRequest | undefined {
    if (request?.id !== input.requestId) return;
    if (request.action !== input.action || (input.sourceRunId && request.sourceRunId !== input.sourceRunId)) {
      throw new DomainError("INVALID_INPUT", "Recovery request id was already used for a different request");
    }
    return request;
  }

  private isUnfinishedDeliveryFailure(goal: GoalRecord, request: GoalRecoveryRequest, target?: WorkflowRun): boolean {
    return goal.status === "failed" && target?.id === request.targetRunId && target.status === "failed"
      && !target.finishedAt && (target.currentStep === "push" || target.currentStep === "pr" || target.currentStep === "checks")
      && request.action === "retry-delivery" && target.recoveryAction === request.action && target.retryOfRunId === request.sourceRunId;
  }

  /**
 * Whether a recorded intent has already been carried out.
   *
   * The intent is cleared by the execution pipeline once it created the attempt. A Goal whose
   * request was never consumed still blocks a new request, so two intents can never race.
   */
  private async intentConsumed(goal: GoalRecord, request: GoalRecoveryRequest): Promise<boolean> {
    const runs = (await this.store.list<WorkflowRun>("runs"))
      .filter(run => run.goalId === goal.id)
      .map(run => WorkflowRunSchema.parse(run));
    const target = runs.find(run => run.id === request.targetRunId);
    const interruptedRepairDelivery = goal.status === "failed" && request.automaticRepair
      && target?.automaticRepair && target.status === "failed" && target.retryOfRunId === request.sourceRunId
      && ["push", "pr", "checks", "merge"].includes(target.currentStep);
    return Boolean(target?.finishedAt || interruptedRepairDelivery) || this.isUnfinishedDeliveryFailure(goal, request, target);
  }

  private async latestRun(goalId: string): Promise<WorkflowRun | undefined> {
    const runs = (await this.store.list<WorkflowRun>("runs"))
      .filter(run => run.goalId === goalId)
      .map(run => WorkflowRunSchema.parse(run))
      .sort((left, right) => right.attempt - left.attempt);
    return runs[0];
  }

  private async effects(goalId: string): Promise<ExternalEffect[]> {
    return (await this.store.list<ExternalEffect>("effects")).filter(effect => effect.goalId === goalId);
  }

  private async assertNoPendingExecution(goalId: string): Promise<void> {
    const lock = await this.store.read<ExecutionLock>("locks", goalId);
    if (lock?.status === "pending") {
      throw new DomainError("INVALID_TRANSITION", `Execution ${lock.executionId} is still pending; wait for it to stop before recovery`);
    }
    if (lock?.status === "unknown") {
      const expiresAt = Date.parse(lock.leaseExpiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt > Date.parse(this.now())) {
        throw new DomainError("EFFECT_UNKNOWN", `Execution ${lock.executionId} has unknown state; reconcile it before recovery`);
      }
    }
  }

  private assertNoAmbiguousEffects(effects: ExternalEffect[]): void {
    const effect = effects.find(item => item.status === "pending" || item.status === "unknown");
    if (!effect) return;
    throw new DomainError("EFFECT_UNKNOWN", `The ${effect.kind} effect is ${effect.status}; reconcile it before recovery`);
  }

  private assertNoConfirmedMerge(goal: GoalRecord, effects: ExternalEffect[]): void {
    if (goal.status === "merged" || effects.some(effect => effect.kind === "merge" && effect.status === "confirmed")) {
      throw new DomainError("INVALID_TRANSITION", "A confirmed merge cannot be retried or continued");
    }
  }

  private assertActionAllowed(goal: GoalRecord, action: GoalRecoveryAction, run?: WorkflowRun, facts = runFacts(run)): void {
    const decision = action === "continue"
      ? canContinueGoal(goal, facts)
      : canRetryGoal(goal, action, facts);
    if (!decision.ok) throw new DomainError("INVALID_TRANSITION", decision.reason ?? "The goal cannot be recovered");
  }

  private async deliveryRecoveryAvailable(goal: GoalRecord, run: WorkflowRun, effects: ExternalEffect[]): Promise<boolean> {
    const evidenceRun = deliveryEvidenceRun(run,
      run.recoveryAction === "retry-delivery" ? await this.store.list<WorkflowRun>("runs") : []);
    if (!evidenceRun) return false;
    const evidence = (await this.store.list<{
      id: string;
      goalId: string;
      runId: string;
      kind: string;
      status: string;
      observedSha?: string;
      criterionId?: string;
      required?: boolean;
    }>("evidence"))
      .filter(item => item.goalId === goal.id && item.runId === evidenceRun.id);
    return hasConfirmedDeliveryRecoverySource(goal, run, effects, evidence, false, evidenceRun.id);
  }

  /**
   * The stage the Goal waits in until the execution pipeline picks the intent up.
   *
   * Every stage here is dispatchable by the scheduler, so a recorded intent is never stranded in
   * a status nothing watches.
   */
  private scheduledStatus(goal: GoalRecord, action: GoalRecoveryAction, run?: WorkflowRun): GoalRecord["status"] {
    if (action === "retry-implementation") return "approved";
    if (action === "retry-verification") return "verifying";
    if (action === "retry-delivery") return "pr-open";
    if (!run && goal.status === "paused") return goal.resumeStatus ?? "clarifying";
    const stage = run?.currentStep.toLowerCase() ?? "";
    if (/verif/.test(stage)) return "verifying";
    if (/review/.test(stage)) return "reviewing";
    if (/deliver|pull.?request|merge|pr/.test(stage)) return "pr-open";
    if (/plan|implement|agent/.test(stage)) return "running";
    return "running";
  }

  private targetRunId(goal: GoalRecord, requestId: string, action: GoalRecoveryAction, run?: WorkflowRun): string {
    if (action === "continue" && run) return run.id;
    const digest = createHash("sha256").update(`${goal.id}\0${requestId}`).digest("hex");
    const prefix = action !== "continue" ? "retry"
      : ["approved", "ready"].includes(goal.resumeStatus ?? "") ? "queue" : "clarification";
    return `${prefix}_${digest}`;
  }

  private async auditRequest(goal: GoalRecord, request: GoalRecoveryRequest): Promise<void> {
    const id = `goal_recovery_${createHash("sha256").update(`${goal.id}\0${request.id}`).digest("hex")}`;
    await this.store.appendEvent({
      schemaVersion: 1,
      id,
      at: request.requestedAt,
      actor: request.automaticRepair ? "goal-agent" : "paseo-client",
      action: "goal.recovery.request",
      goalId: goal.id,
      result: "accepted",
      details: { action: request.action, requestId: request.id, targetRunId: request.targetRunId, automaticRepair: request.automaticRepair },
    });
  }
}
