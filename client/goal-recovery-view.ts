import { recoveryActions } from "../shared/goal-recovery";
import type { GoalRecoveryFacts, GoalRecoveryRunFacts } from "../shared/goal-recovery";
import type { GoalRecoveryAction } from "../shared/model";

export type GoalRecoveryViewRunFacts = GoalRecoveryRunFacts & { stopReason?: string | null };

export function goalRecoveryViewState(
  goal: GoalRecoveryFacts,
  latestRun?: GoalRecoveryViewRunFacts | null,
): { actions: GoalRecoveryAction[]; needsRestore: boolean } {
  const actions = recoveryActions(goal, latestRun)
    .filter((option) => option.available)
    .map((option) => option.action);

  return {
    actions,
    needsRestore: Boolean(goal.archivedAt || goal.deletedAt),
  };
}
