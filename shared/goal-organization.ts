export type GoalBucket = "current" | "history" | "trash";
export type GoalOrganizationAction = "archive" | "trash" | "restore";
export type GoalOrganizationState = { status: string; archivedAt?: string | null; deletedAt?: string | null };

const stoppedStatuses = [
  "merged", "rejected", "blocked", "failed", "paused", "canceled",
];

export function goalBucket(goal: GoalOrganizationState): GoalBucket {
  if (goal.deletedAt) return "trash";
  if (goal.archivedAt) return "history";
  if (["merged", "rejected", "canceled"].includes(goal.status)) return "history";
  return "current";
}

export function canOrganizeGoal(
  goal: GoalOrganizationState,
  action?: GoalOrganizationAction,
): boolean {
  if (!action) return canOrganizeGoal(goal, "archive") || canOrganizeGoal(goal, "trash");
  if (action === "restore") return Boolean(goal.archivedAt || goal.deletedAt);
  if (action === "archive") {
    return !goal.archivedAt && !goal.deletedAt && stoppedStatuses.includes(goal.status);
  }
  return !goal.deletedAt && stoppedStatuses.includes(goal.status);
}
