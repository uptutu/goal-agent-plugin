import type { GoalRow } from "../shared/snapshot";
import { goalBucket } from "../shared/goal-organization";

export type GoalListBucket = "current" | "history" | "trash";

export function goalsInBucket<T extends GoalRow>(goals: T[], bucket: GoalListBucket): T[] {
  return goals.filter((goal) => goalBucket(goal) === bucket);
}

export function visibleGoals<T extends GoalRow>(goals: T[]): T[] {
  return goalsInBucket(goals, "current");
}

export function filterGoals<T extends GoalRow>(goals: T[], query: string, status: string): T[] {
  const normalized = query.trim().toLocaleLowerCase();
  return goals.filter((goal) => {
    const matchesQuery = !normalized || `${goal.title} ${goal.id} ${goal.rawInput}`.toLocaleLowerCase().includes(normalized);
    return matchesQuery && (status === "all" || goal.status === status);
  });
}
