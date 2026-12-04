import type { GoalRecoveryAction } from "./model";

export type GoalRecoveryOption = {
  action: GoalRecoveryAction;
  available: boolean;
  reason?: string;
};

/** The Goal facts a recovery decision is made from. A snapshot row satisfies this shape. */
export type GoalRecoveryFacts = {
  status: string;
  resumeStatus?: string | null;
  archivedAt?: string | null;
  deletedAt?: string | null;
  specHash?: string | null;
};

/** The run facts a recovery decision is made from. An execution row satisfies this shape. */
export type GoalRecoveryRunFacts = {
  id: string;
  status: string;
  finishedAt?: string | null;
  headSha?: string | null;
  specHash?: string | null;
  currentStep?: string | null;
  worktreePath?: string | null;
  recoveryDeliveryAvailable?: boolean | null;
};

export type RecoveryDecision = { ok: boolean; reason?: string };

const RECOVERABLE_RUN_STATUSES = new Set([
  "pending", "running", "planning", "implementing", "verifying", "reviewing",
  "delivering", "merging", "paused", "blocked", "unknown",
]);
const CONTINUABLE_GOAL_STATUSES = new Set(["paused", "blocked"]);
const RETRYABLE_GOAL_STATUSES = new Set(["paused", "blocked", "failed", "canceled"]);
const PRE_CONFIRMATION_RESUME_STATUSES = new Set(["clarifying", "awaiting-confirmation"]);
const PREEXECUTION_RESUME_STATUSES = new Set(["approved", "ready"]);

export function isHiddenGoal(goal: GoalRecoveryFacts): boolean {
  return Boolean(goal.archivedAt || goal.deletedAt);
}

/** A run that stopped without finishing and can still be continued. */
export function hasUnfinishedRecoverableRun(run?: GoalRecoveryRunFacts | null): boolean {
  if (!run || run.finishedAt) return false;
  return RECOVERABLE_RUN_STATUSES.has(run.status);
}

function specBindingHolds(goal: GoalRecoveryFacts, run?: GoalRecoveryRunFacts | null): RecoveryDecision {
  if (!goal.specHash) return { ok: false, reason: "A confirmed specification is required." };
  if (run && run.specHash !== goal.specHash) {
    return { ok: false, reason: "The latest run is bound to a different specification." };
  }
  return { ok: true };
}

/**
 * Whether the unfinished work of a stopped Goal can be continued.
 *
 * Only a stopped Goal is eligible: an active Goal is either executing or waiting for the
 * scheduler, and a canceled Goal needs an explicit retry.
 */
export function canContinueGoal(goal: GoalRecoveryFacts, run?: GoalRecoveryRunFacts | null): RecoveryDecision {
  if (isHiddenGoal(goal)) return { ok: false, reason: "Restore the goal before continuing it." };
  if (goal.status === "canceled") return { ok: false, reason: "A canceled goal needs an explicit retry." };
  if (goal.status === "rejected" || goal.status === "merged") {
    return { ok: false, reason: `A ${goal.status} goal cannot be continued.` };
  }
  if (!CONTINUABLE_GOAL_STATUSES.has(goal.status)) {
    return { ok: false, reason: `A ${goal.status} goal is not stopped; it cannot be continued.` };
  }
  if (run) {
    if (run.finishedAt) return { ok: false, reason: "The latest run already finished." };
    if (!RECOVERABLE_RUN_STATUSES.has(run.status)) {
      return { ok: false, reason: "The latest run cannot be continued." };
    }
    return specBindingHolds(goal, run);
  }
  if (goal.status === "paused" && PRE_CONFIRMATION_RESUME_STATUSES.has(goal.resumeStatus ?? "")) {
    return { ok: true };
  }
  if (goal.status === "paused" && PREEXECUTION_RESUME_STATUSES.has(goal.resumeStatus ?? "")) {
    return specBindingHolds(goal);
  }
  return { ok: false, reason: "There is no unfinished run to continue." };
}

/**
 * Whether a stopped Goal may be retried, and which attempt the retry needs.
 *
 * An unfinished run is continued instead of retried: the old attempt keeps its worktree and its
 * evidence, and a second attempt would duplicate it.
 */
export function canRetryGoal(goal: GoalRecoveryFacts, action: GoalRecoveryAction, run?: GoalRecoveryRunFacts | null): RecoveryDecision {
  if (isHiddenGoal(goal)) return { ok: false, reason: "Restore the goal before retrying it." };
  if (!RETRYABLE_GOAL_STATUSES.has(goal.status)) {
    return { ok: false, reason: `A ${goal.status} goal cannot be retried.` };
  }
  if (run?.status === "canceled" && !run.finishedAt && action !== "retry-implementation") {
    return { ok: false, reason: "The prior Agent session must be confirmed stopped before verification or delivery can be retried." };
  }
  if (hasUnfinishedRecoverableRun(run)) {
    return { ok: false, reason: "The unfinished run must be continued before a retry." };
  }
  if (!run) return { ok: false, reason: "A recorded source run is required before retrying." };
  const binding = specBindingHolds(goal, run);
  if (!binding.ok) return binding;
  if (action === "retry-verification" && (!run?.headSha || !run.worktreePath)) {
    return { ok: false, reason: "A recorded worktree and commit SHA are required to retry verification." };
  }
  if (action === "retry-delivery" && run?.recoveryDeliveryAvailable !== true) {
    return { ok: false, reason: "Delivery retry requires a recorded push attempt and complete review evidence for the same commit." };
  }
  return { ok: true };
}

/**
 * The recovery actions a person may choose for a Goal.
 *
 * The server decides whether a request is actually allowed; this list tells the console which
 * choices to offer and why the others are unavailable.
 */
export function recoveryActions(goal: GoalRecoveryFacts, run?: GoalRecoveryRunFacts | null): GoalRecoveryOption[] {
  const continueDecision = canContinueGoal(goal, run);
  const options: GoalRecoveryOption[] = [
    { action: "continue", available: continueDecision.ok, ...(continueDecision.reason ? { reason: continueDecision.reason } : {}) },
  ];
  for (const action of ["retry-implementation", "retry-verification", "retry-delivery"] as const) {
    const decision = canRetryGoal(goal, action, run);
    options.push({ action, available: decision.ok, ...(decision.reason ? { reason: decision.reason } : {}) });
  }
  return options;
}
