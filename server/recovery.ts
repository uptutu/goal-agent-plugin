import type { Effect, GoalRecord, WorkflowRun } from "../shared/model";
import type { GitDelivery, GitHubDelivery } from "./delivery";
import { transitionGoal } from "./goals/lifecycle";
import { StateStore } from "./state/store";
import { workspaceStateKey } from "./workspaces/key";

export type RecoveryDeliveries = { git: GitDelivery; github: GitHubDelivery };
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
export type RecoveryReport = { recoveredLeases: number; reconciledEffects: number; blockedGoals: string[] };

export async function recoverState({ store, deliveries, now }: RecoveryInput): Promise<RecoveryReport> {
  const report: RecoveryReport = { recoveredLeases: 0, reconciledEffects: 0, blockedGoals: [] };
  const effects = await store.list<Effect>("effects");
  for (const effect of effects) {
    const goal = await store.read<GoalRecord>("goals", effect.goalId);
    // Recovery requires a proven Goal owner. Missing Goals and unmapped legacy Goals are
    // ownerless/read-only; a legacy `projectId` equal to a Workspace ID is never authorization.
    if (!goal?.workspaceId) continue;
    if (effect.status === "confirmed") {
      if (effect.kind === "merge" && effect.sha && goal && ["merging", "reviewing", "pr-open"].includes(goal.status)) {
        await store.write("goals", goal.id, transitionGoal(goal, { type: "merge", sha: effect.sha }));
        const runs = await store.list<WorkflowRun>("runs");
        for (const run of runs.filter((item) => item.goalId === goal.id && item.status !== "merged")) await store.write("runs", run.id, { ...run, status: "merged", finishedAt: goal.mergedAt ?? now() });
      } else if (effect.kind === "pr" && goal && goal.status === "reviewing") {
        await store.write("goals", goal.id, transitionGoal(goal, { type: "set", status: "pr-open" }));
      } else if (effect.kind === "push" && goal && ["reviewing", "verifying"].includes(goal.status)) {
        await store.write("goals", goal.id, transitionGoal(goal, { type: "set", status: "reviewing" }));
      }
      continue;
    }
    if (effect.status === "failed") continue;
    try {
      const { git, github } = await deliveries(effect.goalId);
      let update: Effect = { ...effect };
      if (effect.kind === "push" && effect.branch) {
        const sha = await git.remoteHead(effect.branch);
        update = { ...effect, status: "confirmed", sha };
      } else if (effect.kind === "pr" && effect.prNumber) {
        const pr = await github.inspectPr(effect.prNumber);
        update = { ...effect, status: pr.exists ? "confirmed" : "unknown" };
      } else if (effect.kind === "merge" && effect.prNumber) {
        const pr = await github.inspectPr(effect.prNumber);
        update = { ...effect, status: pr.state === "MERGED" ? "confirmed" : "unknown", sha: pr.mergedSha };
        if (update.status === "confirmed" && update.sha) {
          if (goal && goal.status === "merging") await store.write("goals", goal.id, transitionGoal(goal, { type: "merge", sha: update.sha }));
        }
      }
      if (update.status !== "confirmed") throw new Error(`Cannot reconcile ${effect.kind}`);
      await store.write("effects", effect.id, update);
      report.reconciledEffects++;
    } catch {
      report.blockedGoals.push(effect.goalId);
      await store.write("effects", effect.id, { ...effect, status: "unknown" });
      if (goal && !["blocked", "merged", "canceled", "rejected"].includes(goal.status)) {
        await store.write("goals", goal.id, transitionGoal(goal, { type: "block", reason: `External ${effect.kind} effect requires reconciliation` }));
      }
      await store.appendEvent({ schemaVersion: 1, id: `recovery_${effect.id}_${Date.parse(now())}`, at: now(), actor: "system", action: "recovery.blocked", goalId: effect.goalId, result: "unknown", details: { kind: effect.kind } });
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
  for (const lock of await store.list<{ executionId: string; goalId: string; step: string; leaseExpiresAt: string; status: string }>("locks")) {
    const goal = await store.read<GoalRecord>("goals", lock.goalId);
    if (!goal?.workspaceId) continue;
    if (lock.status === "pending" || lock.status === "unknown") {
      await store.write("locks", lock.goalId, { ...lock, status: "unknown" });
      report.recoveredLeases++;
    }
  }
  return report;
}
