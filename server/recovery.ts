import type { Effect, GoalRecord, WorkflowRun } from "../shared/model";
import type { GitDelivery, GitHubDelivery } from "./delivery";
import { transitionGoal } from "./goals/lifecycle";
import { StateStore } from "./state/store";

export type RecoveryInput = { store: StateStore; git: GitDelivery; github: GitHubDelivery; now: () => string };
export type RecoveryReport = { recoveredLeases: number; reconciledEffects: number; blockedGoals: string[] };

export async function recoverState({ store, git, github, now }: RecoveryInput): Promise<RecoveryReport> {
  const report: RecoveryReport = { recoveredLeases: 0, reconciledEffects: 0, blockedGoals: [] };
  const effects = await store.list<Effect>("effects");
  for (const effect of effects) {
    if (effect.status === "confirmed") {
      const goal = await store.read<GoalRecord>("goals", effect.goalId);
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
          const goal = await store.read<GoalRecord>("goals", effect.goalId);
          if (goal && goal.status === "merging") await store.write("goals", goal.id, transitionGoal(goal, { type: "merge", sha: update.sha }));
        }
      }
      if (update.status !== "confirmed") throw new Error(`Cannot reconcile ${effect.kind}`);
      await store.write("effects", effect.id, update);
      report.reconciledEffects++;
    } catch {
      report.blockedGoals.push(effect.goalId);
      await store.write("effects", effect.id, { ...effect, status: "unknown" });
      const goal = await store.read<GoalRecord>("goals", effect.goalId);
      if (goal && !["blocked", "merged", "canceled", "rejected"].includes(goal.status)) {
        await store.write("goals", goal.id, transitionGoal(goal, { type: "block", reason: `External ${effect.kind} effect requires reconciliation` }));
      }
      await store.appendEvent({ schemaVersion: 1, id: `recovery_${effect.id}_${Date.parse(now())}`, at: now(), actor: "system", action: "recovery.blocked", goalId: effect.goalId, result: "unknown", details: { kind: effect.kind } });
    }
  }
  for (const goal of await store.list<GoalRecord>("goals")) {
    if (goal.status !== "merged" || !goal.mergedAt) continue;
    const nextScanAt = new Date(Date.parse(goal.mergedAt) + 3_600_000).toISOString();
    const state = await store.read<{ nextScanAt?: string; lastMergedAt?: string }>("rsi", goal.projectId);
    if (!state?.nextScanAt || Date.parse(state.nextScanAt) < Date.parse(nextScanAt)) {
      await store.write("rsi", goal.projectId, { projectId: goal.projectId, lastMergedAt: goal.mergedAt, nextScanAt, lastStatus: "merged", failures: 0 });
    }
  }
  for (const lock of await store.list<{ executionId: string; goalId: string; step: string; leaseExpiresAt: string; status: string }>("locks")) {
    if (lock.status === "pending" || lock.status === "unknown") {
      await store.write("locks", lock.goalId, { ...lock, status: "unknown" });
      report.recoveredLeases++;
    }
  }
  return report;
}
