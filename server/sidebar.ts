import { isWaitingForPerson, type GoalSidebarCount } from "../shared/sidebar";
import type { StateStore } from "./state/store";

/**
 * Host-wide actionable counts for the sidebar badge. This is deliberately separate from the
 * Workspace-scoped snapshot: the badge summarizes work across every Workspace, including
 * ownerless legacy Goals that no Workspace snapshot may claim.
 */
export async function readSidebarCount(store: StateStore): Promise<GoalSidebarCount> {
  const [goals, proposals, approvals] = await Promise.all([
    store.list<{ status?: unknown }>("goals"),
    store.list<{ status?: unknown }>("proposals"),
    store.list<unknown>("approvals"),
  ]);
  return {
    goals: goals.filter((goal) => isWaitingForPerson(typeof goal.status === "string" ? goal.status : "")).length,
    proposals: proposals.filter((proposal) => proposal.status === "pending-approval").length,
    approvals: approvals.length,
  };
}
