import { randomUUID } from "node:crypto";
import type { Effect, GoalRecord, WorkflowRun } from "../shared/model";
import type { GitDelivery, GitHubDelivery } from "./delivery";
import { transitionGoal } from "./goals/lifecycle";
import type { ExecutionLock } from "./scheduler";
import { StateStore } from "./state/store";
import { workspaceStateKey } from "./workspaces/key";

export type RecoveryDeliveries = {
  git: GitDelivery;
  github: GitHubDelivery;
  /** The base branch of the Workspace, so a pull request is looked up by branch and base. */
  baseBranch?: string;
};
export type RecoveryInput = {
  store: StateStore;
  /**
   * Delivery clients resolved per Goal, so each external effect is reconciled in the
   * Workspace that owns the Goal. Throwing here blocks the Goal instead of silently
   * reconciling against the wrong repository.
   */
  deliveries: (goalId: string) => Promise<RecoveryDeliveries>;
  now: () => string;
};
export type RecoveryReport = {
  recoveredLeases: number;
  reconciledEffects: number;
  blockedGoals: string[];
  interruptedExecutions: string[];
  /** Effects that never happened. They stay open, so the delivery can retry them later. */
  pendingEffects: string[];
};

/** A Goal that cannot change any more. Its record is read, never written. */
const TERMINAL_GOAL_STATUSES = ["merged", "canceled", "rejected", "blocked", "failed", "paused", "rsi-cooldown"];

/** What the reconciliation of one external effect found. */
type Reconciliation =
  | { status: "confirmed"; effect: Effect; reviewedSha?: string }
  | { status: "pending"; reason: string }
  | { status: "unknown"; reason: string };

/** A pull request as it is read back from the remote. */
type PullRequestDetail = { number: number; exists: boolean; state: string; headSha?: string; mergedSha?: string; mergedAt?: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The newest run that carries a reviewed commit: the only commit a delivery may carry. */
function latestReviewedSha(runs: WorkflowRun[]): string | undefined {
  return [...runs].filter((run) => run.headSha).sort((a, b) => b.attempt - a.attempt)[0]?.headSha;
}

/**
 * The run a settled merge belongs to. A known reviewed commit names exactly the run that
 * carried it; without one it is the newest reviewed run. Earlier attempts of the same Goal
 * are never settled by a merge they did not take part in.
 */
function runOfMerge(runs: WorkflowRun[], sha?: string): WorkflowRun[] {
  const sorted = [...runs].sort((a, b) => b.attempt - a.attempt);
  if (sha) return sorted.filter((run) => run.headSha === sha);
  const newest = sorted.find((run) => run.headSha) ?? sorted[0];
  return newest ? [newest] : [];
}

/** Writes a Goal only when it can still change. A paused or settled Goal is left alone. */
async function setGoalStatus(store: StateStore, goal: GoalRecord, status: GoalRecord["status"]): Promise<GoalRecord | undefined> {
  if (TERMINAL_GOAL_STATUSES.includes(goal.status)) return undefined;
  if (goal.status === status) return goal;
  try {
    const next = transitionGoal(goal, { type: "set", status });
    await store.write("goals", goal.id, next);
    return next;
  } catch {
    return undefined;
  }
}

/** Blocks a Goal that needs a person. A Goal that cannot change any more is never blocked. */
async function blockGoal(store: StateStore, goal: GoalRecord, reason: string): Promise<boolean> {
  if (TERMINAL_GOAL_STATUSES.includes(goal.status)) return false;
  try {
    await store.write("goals", goal.id, transitionGoal(goal, { type: "block", reason }));
    return true;
  } catch {
    return false;
  }
}

/** The path a Goal walks to `merging`, so a merge can be finalized after a crash. */
function planToMerging(goal: GoalRecord): GoalRecord | undefined {
  const path = ["verifying", "reviewing", "pr-open", "merging"] as const;
  let current = goal;
  for (const step of path) {
    const here = path.indexOf(current.status as (typeof path)[number]);
    if (here >= 0 && here >= path.indexOf(step)) continue;
    try {
      current = transitionGoal(current, { type: "set", status: step });
    } catch {
      return undefined;
    }
  }
  return current;
}

/** Marks the runs of a settled merge. The reviewed commit names the run that carried it. */
async function markRunsMerged(store: StateStore, runs: WorkflowRun[], sha: string | undefined, mergedAt: string): Promise<void> {
  for (const run of runOfMerge(runs, sha)) {
    if (run.status === "merged") continue;
    await store.write("runs", run.id, { ...run, status: "merged", finishedAt: mergedAt });
  }
}

/**
 * The pull requests that exist for a head branch, each with the commit it actually carries.
 * A pull request whose head cannot be read is reported, never confirmed.
 */
async function pullRequestsForBranch(github: GitHubDelivery, branch: string, base?: string): Promise<PullRequestDetail[]> {
  const candidates = await github.findPr({ branch, base });
  const details: PullRequestDetail[] = [];
  for (const candidate of candidates) {
    const detail = await github.inspectPr(candidate.number);
    details.push({ number: candidate.number, ...detail, headSha: detail.headSha ?? candidate.headSha });
  }
  return details;
}

/** A pull request of the head branch, read back with the commit it carries. */
async function pullRequest(github: GitHubDelivery, number: number): Promise<PullRequestDetail> {
  return { number, ...(await github.inspectPr(number)) };
}

/**
 * A push is confirmed when the remote branch carries exactly the reviewed commit. A legacy
 * effect that never recorded one is only confirmed when the newest run names that commit.
 */
async function reconcilePush(effect: Effect, runs: WorkflowRun[], git: GitDelivery): Promise<Reconciliation> {
  const expected = effect.sha ?? latestReviewedSha(runs);
  if (!expected) return { status: "unknown", reason: "The pending push records no reviewed commit and no run names one" };
  if (!effect.branch) return { status: "unknown", reason: "The pending push names no branch" };
  let remote: string;
  try {
    remote = await git.remoteHead(effect.branch);
  } catch (error) {
    if (/not found/i.test(describe(error))) return { status: "pending", reason: `Branch ${effect.branch} is not on the remote yet` };
    return { status: "unknown", reason: `Cannot read the remote branch ${effect.branch}: ${describe(error)}` };
  }
  if (remote !== expected) return { status: "unknown", reason: `Remote branch ${effect.branch} carries ${remote}, not the reviewed ${expected}` };
  return { status: "confirmed", effect: { ...effect, status: "confirmed", sha: remote }, reviewedSha: expected };
}

/**
 * A pull request is confirmed when it carries the reviewed commit. Without a number it is
 * looked up by its head branch — never opened again.
 */
async function reconcilePr(effect: Effect, runs: WorkflowRun[], github: GitHubDelivery, base?: string): Promise<Reconciliation> {
  const expected = effect.sha ?? latestReviewedSha(runs);
  if (!expected) return { status: "unknown", reason: "The pending pull request records no reviewed commit and no run names one" };
  const details = effect.prNumber
    ? [await pullRequest(github, effect.prNumber)]
    : effect.branch
      ? await pullRequestsForBranch(github, effect.branch, base)
      : [];
  if (!details.length) {
    if (!effect.branch && !effect.prNumber) return { status: "unknown", reason: "The pending pull request names neither a number nor a branch" };
    return { status: "pending", reason: "The pull request does not exist yet" };
  }
  const match = details.find((pr) => pr.exists && pr.headSha === expected);
  if (match) return { status: "confirmed", effect: { ...effect, status: "confirmed", prNumber: match.number, sha: expected }, reviewedSha: expected };
  const carried = details.find((pr) => pr.exists);
  if (!carried) return { status: "pending", reason: "The pull request cannot be read yet" };
  return { status: "unknown", reason: `Pull request #${carried.number} carries ${carried.headSha ?? "another commit"}, not the reviewed ${expected}` };
}

/**
 * A merge is confirmed when the pull request is merged and it merged the reviewed commit.
 * The effect records the merge commit; the reviewed commit stays the head that was merged.
 */
async function reconcileMerge(effect: Effect, runs: WorkflowRun[], github: GitHubDelivery, base?: string): Promise<Reconciliation> {
  const expected = effect.sha ?? latestReviewedSha(runs);
  if (!expected) return { status: "unknown", reason: "The pending merge records no reviewed commit and no run names one" };
  const details = effect.prNumber
    ? [await pullRequest(github, effect.prNumber)]
    : effect.branch
      ? await pullRequestsForBranch(github, effect.branch, base)
      : [];
  if (!details.length) {
    if (!effect.branch && !effect.prNumber) return { status: "unknown", reason: "The pending merge names neither a number nor a branch" };
    return { status: "unknown", reason: `No pull request of ${effect.branch} was found for the pending merge` };
  }
  const merged = details.find((pr) => pr.exists && pr.state === "MERGED" && pr.mergedSha);
  // A Goal that is merging is skipped by the scheduler: nothing would ever retry this merge
  // on its own. A merge that cannot be confirmed therefore stops the Goal with a reason a
  // person can act on, instead of leaving it in `merging` forever.
  if (!merged) return { status: "unknown", reason: `Pull request #${details[0].number} of the pending merge is not merged yet, and no automatic retry can settle it` };
  if (merged.headSha !== expected) return { status: "unknown", reason: `The merged pull request #${merged.number} carried ${merged.headSha ?? "another commit"}, not the reviewed ${expected}` };
  return { status: "confirmed", effect: { ...effect, status: "confirmed", prNumber: merged.number, sha: merged.mergedSha }, reviewedSha: expected };
}

async function reconcileEffect(effect: Effect, runs: WorkflowRun[], git: GitDelivery, github: GitHubDelivery, base?: string): Promise<Reconciliation> {
  if (effect.kind === "push") return reconcilePush(effect, runs, git);
  if (effect.kind === "pr") return reconcilePr(effect, runs, github, base);
  return reconcileMerge(effect, runs, github, base);
}

/**
 * Applies an effect that is confirmed: the Goal moves on, and the run that carried the
 * reviewed commit is settled even when the crash happened before the run was updated.
 */
async function applyConfirmedEffect(store: StateStore, goal: GoalRecord, effect: Effect, runs: WorkflowRun[], reviewedSha: string | undefined, now: () => string): Promise<void> {
  if (effect.kind === "merge") {
    const sha = effect.sha;
    if (!sha) return;
    const mergedAt = goal.status === "merged" ? goal.mergedAt ?? now() : now();
    const merging = planToMerging(goal);
    if (merging) {
      const merged = transitionGoal(merging, { type: "merge", sha });
      merged.mergedAt = mergedAt;
      await store.write("goals", goal.id, merged);
    }
    // The run that carried the reviewed commit is settled even when the Goal was already
    // merged: the crash happened between the merge and the run update.
    await markRunsMerged(store, runs, reviewedSha, mergedAt);
    return;
  }
  if (effect.kind === "pr") {
    // A confirmed pull request opens the pull-request stage. The Goal only ever moves
    // forward: a confirmed push must never send it back.
    if (["verifying", "reviewing"].includes(goal.status)) await setGoalStatus(store, goal, "pr-open");
    return;
  }
  // A confirmed push carries the Goal from the verification into the review. A Goal that
  // already opened its pull request stays there.
  if (goal.status === "verifying") await setGoalStatus(store, goal, "reviewing");
}

export async function recoverState({ store, deliveries, now }: RecoveryInput): Promise<RecoveryReport> {
  const report: RecoveryReport = { recoveredLeases: 0, reconciledEffects: 0, blockedGoals: [], interruptedExecutions: [], pendingEffects: [] };
  const effects = await store.list<Effect>("effects");
  for (const effect of effects) {
    const goal = await store.read<GoalRecord>("goals", effect.goalId);
    // Recovery requires a proven Goal owner. Missing Goals and unmapped legacy Goals are
    // ownerless/read-only; a legacy `projectId` equal to a Workspace ID is never authorization.
    if (!goal?.workspaceId) continue;
    if (effect.status === "failed") continue;
    const runs = (await store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goal.id);
    if (effect.status === "confirmed") {
      await applyConfirmedEffect(store, goal, effect, runs, undefined, now);
      continue;
    }
    try {
      const { git, github, baseBranch } = await deliveries(effect.goalId);
      const result = await reconcileEffect(effect, runs, git, github, baseBranch);
      if (result.status === "confirmed") {
        await store.write("effects", effect.id, result.effect);
        report.reconciledEffects++;
        await applyConfirmedEffect(store, goal, result.effect, runs, result.reviewedSha, now);
        continue;
      }
      if (result.status === "pending") {
        // The effect never happened. It stays open, so the delivery can retry it later.
        await store.write("effects", effect.id, { ...effect, status: "pending" });
        report.pendingEffects.push(effect.id);
        await store.appendEvent({ schemaVersion: 1, id: `recovery_pending_${randomUUID()}`, at: now(), actor: "system", action: "recovery.effect.pending", goalId: effect.goalId, result: "pending", details: { kind: effect.kind, reason: result.reason } });
        continue;
      }
      await blockEffect(store, goal, effect, result.reason, now, report);
    } catch (error) {
      await blockEffect(store, goal, effect, describe(error), now, report);
    }
  }
  for (const goal of await store.list<GoalRecord>("goals")) {
    if (goal.status !== "merged" || !goal.mergedAt || !goal.workspaceId) continue;
    const nextScanAt = new Date(Date.parse(goal.mergedAt) + 3_600_000).toISOString();
    // Cooldown state is owned by the Goal's explicit Workspace. The filename key is always
    // `workspaceStateKey` — raw Workspace IDs are opaque and may be path-like, so they appear only
    // inside record fields for domain identity and exact matching.
    const ownerId = goal.workspaceId;
    const key = workspaceStateKey(ownerId);
    const state = await store.read<{ workspaceId?: string; nextScanAt?: string; lastMergedAt?: string }>("rsi-cycles", key);
    // The key is only a location, not ownership proof. An existing ownerless/legacy cycle (or one
    // naming another Workspace) must remain untouched rather than being adopted by this repair.
    if (state && state.workspaceId !== ownerId) continue;
    if (!state?.nextScanAt || Date.parse(state.nextScanAt) < Date.parse(nextScanAt)) {
      await store.write("rsi-cycles", key, {
        workspaceId: ownerId,
        running: false, failures: 0, lastMergedAt: goal.mergedAt, nextScanAt, lastStatus: "merged",
      });
    }
  }
  for (const lock of await store.list<ExecutionLock>("locks")) {
    const goal = await store.read<GoalRecord>("goals", lock.goalId);
    if (!goal?.workspaceId) continue;
    if (lock.status === "pending" || lock.status === "unknown") {
      // The execution this lock described is gone. The lease is released so the Goal can be
      // dispatched again, and the interruption is recorded for the operations log: the Goal is
      // continued from its recorded handles, never replayed from the beginning.
      await store.write("locks", lock.goalId, { ...lock, status: "unknown", leaseExpiresAt: now() });
      report.recoveredLeases++;
      if (["running", "verifying"].includes(goal.status)) {
        report.interruptedExecutions.push(goal.id);
        await store.appendEvent({
          schemaVersion: 1, id: `recovery_${lock.goalId}_${Date.parse(now())}`, at: now(), actor: "system",
          action: "recovery.execution.interrupted", goalId: goal.id, result: "unknown",
          details: { status: goal.status, leaseExpiresAt: lock.leaseExpiresAt },
        });
      }
      continue;
    }
    if (lock.status === "confirmed" && Date.parse(lock.leaseExpiresAt) > Date.parse(now())) {
      // A settled Goal must never hold its Project with an hour-long lease. The lease expires so
      // the next Goal of that Project is not starved, and the Goal itself is revisited on the
      // next normal tick.
      await store.write("locks", lock.goalId, { ...lock, leaseExpiresAt: now() });
    }
  }
  return report;
}

/**
 * An effect that cannot be reconciled is unknown: the Goal needs a person, and a Goal that
 * cannot change any more — paused, canceled, merged — is left exactly as it is.
 */
async function blockEffect(store: StateStore, goal: GoalRecord, effect: Effect, reason: string, now: () => string, report: RecoveryReport): Promise<void> {
  report.blockedGoals.push(effect.goalId);
  await store.write("effects", effect.id, { ...effect, status: "unknown" });
  await blockGoal(store, goal, `External ${effect.kind} effect requires reconciliation: ${reason}`);
  await store.appendEvent({ schemaVersion: 1, id: `recovery_blocked_${randomUUID()}`, at: now(), actor: "system", action: "recovery.blocked", goalId: effect.goalId, result: "unknown", details: { kind: effect.kind, reason } });
}
