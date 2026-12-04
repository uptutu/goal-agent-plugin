import { randomUUID } from "node:crypto";
import type { Effect, GoalRecord, GoalRecoveryAction, WorkflowRun } from "../../shared/model";
import { transitionGoal } from "../goals/lifecycle";
import { StateStore } from "../state/store";

/**
 * What the scheduler may do with a Goal it picked up.
 *
 * `run` starts a fresh execution, `resume-pr` continues the pull-request path, and
 * `resume-execution` re-attaches to the agent that was still running when the process died.
 * `block` is the explicit, actionable blocked recovery: the interrupted work cannot be replayed
 * without duplicating an external effect, so the Goal is stopped with a reason a person can act
 * on instead of being silently failed or replayed.
 */
export type ExecutionRecoveryPlan =
  | { kind: "run" }
  | { kind: "recover-request"; action: GoalRecoveryAction; targetRunId: string }
  | { kind: "resume-pr" }
  | { kind: "resume-execution"; runId: string }
  | { kind: "resume-verification"; runId: string; headSha: string }
  | { kind: "resume-merge"; runId: string }
  | { kind: "block"; reason: string }
  | { kind: "skip"; reason: string };

export type ExecutionRecoveryInput = {
  store: StateStore;
  goal: GoalRecord;
  /**
   * Reads the current HEAD of a worktree. A verification may only be resumed when the worktree
   * still points at the commit that was recorded for it.
   */
  currentHeadSha?: (worktreePath: string) => Promise<string | null>;
};

/**
 * The newest run of a Goal. Runs are numbered by attempt, so the highest attempt is the one
 * that was in flight.
 */
export async function latestRun(store: StateStore, goalId: string): Promise<WorkflowRun | undefined> {
  const runs = (await store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goalId);
  if (!runs.length) return undefined;
  return runs.sort((a, b) => b.attempt - a.attempt)[0];
}

async function outboundEffects(store: StateStore, goalId: string): Promise<Effect[]> {
  const effects = await store.list<Effect>("effects");
  return effects.filter((effect) => effect.goalId === goalId);
}

/**
 * Decides how an interrupted Goal may continue.
 *
 * The rule is "never replay an effect that may already have happened". A run that is still in
 * its implementation agent can be re-attached to, because no branch, push, or pull request
 * exists yet. A run that reached verification cannot: its branch is already committed, and
 * replaying the pipeline would commit and push a second time.
 */
export async function planGoalExecution(input: ExecutionRecoveryInput): Promise<ExecutionRecoveryPlan> {
  const { store, goal } = input;
  if (goal.archivedAt || goal.deletedAt) return { kind: "skip", reason: `Goal ${goal.id} is hidden; restore it before recovery.` };
  const recoveryRequest = goal.recoveryRequest;
  if (recoveryRequest) {
    const target = await store.read<WorkflowRun>("runs", recoveryRequest.targetRunId);
    if (target?.finishedAt) return { kind: "skip", reason: `Recovery attempt ${target.id} is already settled.` };
    return { kind: "recover-request", action: recoveryRequest.action, targetRunId: recoveryRequest.targetRunId };
  }
  const run = await latestRun(store, goal.id);

  if (["approved", "ready"].includes(goal.status)) return { kind: "run" };

  if (goal.status === "running") {
    if (!run) {
      return {
        kind: "block",
        reason: `Goal ${goal.id} was interrupted before its run was recorded, so no execution can be continued. Cancel or reject this Goal in the console to release the Project.`,
      };
    }
    // The executor decides what the interruption allows: it re-attaches to a running agent,
    // continues from a finished plan, plans again in an existing worktree, or starts over when
    // the run created nothing at all.
    return { kind: "resume-execution", runId: run.id };
  }

  if (goal.status === "verifying") {
    if (!run?.headSha || !run.baseSha || !run.worktreePath) {
      return {
        kind: "block",
        reason: `Verification of Goal ${goal.id} was interrupted and its run does not record a base, a head, and a worktree, so the verification cannot be resumed. Cancel or reject this Goal in the console; the recorded evidence stays in the run history.`,
      };
    }
    const effects = await outboundEffects(store, goal.id);
    if (effects.length) {
      return {
        kind: "block",
        reason: `Goal ${goal.id} already recorded an outbound effect (${effects.map((effect) => effect.kind).join(", ")}), so its verification cannot be resumed without duplicating it. State recovery reconciles those effects; cancel or reject this Goal in the console if it stays blocked.`,
      };
    }
    if (input.currentHeadSha && !(run.automaticRepair && run.currentStep === "prepare")) {
      let head: string | null = null;
      try {
        head = await input.currentHeadSha(run.worktreePath);
      } catch {
        head = null;
      }
      if (head !== run.headSha) {
        return {
          kind: "block",
          reason: `The worktree of Goal ${goal.id} does not point at the recorded commit any more, so its verification cannot be resumed on that change. Cancel or reject this Goal in the console; the recorded evidence stays in the run history.`,
        };
      }
    }
    return { kind: "resume-verification", runId: run.id, headSha: run.headSha };
  }

  if (["reviewing", "pr-open"].includes(goal.status)) {
    if (!run?.headSha || !run.worktreePath) {
      return {
        kind: "block",
        reason: `Goal ${goal.id} has no committed branch recorded for its pull request, so the delivery cannot be continued. Cancel or reject this Goal in the console; the pull request stays open for a person to close.`,
      };
    }
    return { kind: "resume-pr" };
  }

  if (goal.status === "merging") {
    const effect = await store.read<Effect>("effects", `${goal.id}-merge`);
    if (!effect) {
      // The pipeline marks a Goal `merging` right before it records the merge effect and calls
      // the merge. Without that effect the merge was never issued: nothing was merged, and the
      // delivery is continued from the pull request instead of being blocked.
      if (!run?.headSha || !run.worktreePath) {
        return {
          kind: "block",
          reason: `Goal ${goal.id} was interrupted while merging before its merge effect was recorded, and its run does not record the commit that was to be merged. Cancel or reject this Goal in the console; the pull request stays open for a person to merge.`,
        };
      }
      return { kind: "resume-merge", runId: run.id };
    }
    return { kind: "skip", reason: "The merge effect is recorded and is reconciled by state recovery." };
  }

  return { kind: "skip", reason: `Goal ${goal.id} is ${goal.status}; no execution is due.` };
}

/**
 * Puts a Goal whose merge never started back into the pull-request stage.
 *
 * The merge effect is written before the merge is issued, so a `merging` Goal without that
 * effect was interrupted in between: no merge command was ever sent. The Goal returns to
 * `pr-open`, where the veto window, the CI checks, and the merge decision are evaluated again
 * before anything is merged. The recorded veto deadline is kept, so the merge is never
 * allowed earlier than the window it already had.
 *
 * The status is written directly: `merging → pr-open` is not a transition a Goal may take on
 * its own, because a Goal that is really merging must never fall back on its own.
 */
export async function prepareMergeRecovery(input: { store: StateStore; goal: GoalRecord; now?: () => string }): Promise<GoalRecord | null> {
  const now = input.now ?? (() => new Date().toISOString());
  const current = await input.store.read<GoalRecord>("goals", input.goal.id);
  if (!current || current.status !== "merging") return current;
  const restored: GoalRecord = { ...current, revision: current.revision + 1, status: "pr-open" };
  const saved = await input.store.compareAndSwap<GoalRecord>("goals", current.id, stored => stored?.status === "merging" && stored.revision === current.revision, restored);
  if (!saved) return input.store.read<GoalRecord>("goals", current.id);
  await input.store.appendEvent({
    schemaVersion: 1, id: randomUUID(), at: now(), actor: "system", action: "recovery.execution.merge-restart",
    goalId: current.id, result: "ok", details: { reason: "The merge was never started, so the delivery continues from the pull request." },
  });
  return restored;
}

/**
 * Stops a Goal that cannot be continued, with a reason a person can act on.
 *
 * The Goal is blocked rather than failed: a blocked Goal keeps its history, its evidence, and its
 * recorded effects, and it can still be approved or cancelled from the console. The block is
 * idempotent — a Goal that already moved on is never rewritten.
 */
export async function applyBlockedRecovery(input: { store: StateStore; goal: GoalRecord; reason: string; now?: () => string }): Promise<GoalRecord | null> {
  const now = input.now ?? (() => new Date().toISOString());
  const current = await input.store.read<GoalRecord>("goals", input.goal.id);
  if (!current) return null;
  // The Goal moved on while the plan was made; its own state wins.
  if (current.status !== input.goal.status) return current;
  if (["blocked", "failed", "merged", "canceled", "rejected", "paused"].includes(current.status)) return current;
  const blocked = transitionGoal(current, { type: "block", reason: input.reason });
  const saved = await input.store.compareAndSwap<GoalRecord>("goals", current.id, stored => stored?.status === current.status && stored.revision === current.revision, blocked);
  if (!saved) return input.store.read<GoalRecord>("goals", current.id);
  await input.store.appendEvent({
    schemaVersion: 1, id: randomUUID(), at: now(), actor: "system", action: "recovery.execution.blocked",
    goalId: current.id, result: "blocked", details: { reason: input.reason },
  });
  return blocked;
}
