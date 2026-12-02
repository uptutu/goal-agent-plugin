import type { GoalSidebarCount } from "../shared/sidebar";

/** The badge sums the Host aggregate's three actionable counts. */
export function sidebarBadgeCount(counts: GoalSidebarCount | undefined): number {
  return counts ? counts.goals + counts.proposals + counts.approvals : 0;
}
