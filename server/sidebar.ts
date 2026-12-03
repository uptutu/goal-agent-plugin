import { isWaitingForPerson, type GoalSidebarCount } from "../shared/sidebar";
import { goalBucket } from "../shared/goal-organization";
import type { StateStore } from "./state/store";

/**
 * Host-wide actionable counts for the sidebar badge. This is deliberately separate from the
 * Workspace-scoped snapshot: the badge summarizes work across every Workspace, including
 * ownerless legacy Goals that no Workspace snapshot may claim.
 */
export async function readSidebarCount(store: StateStore): Promise<GoalSidebarCount> {
  const [goals, proposals, approvals] = await Promise.all([
    store.list<Record<string, unknown>>("goals"),
    store.list<{ status?: unknown }>("proposals"),
    store.list<unknown>("approvals"),
  ]);
  const goalRecords = goals.filter((goal): goal is Record<string, unknown> & { status: string } =>
    typeof goal.status === "string");
  const organizationState = (goal: Record<string, unknown> & { status: string }) => ({
    status: goal.status,
    archivedAt: typeof goal.archivedAt === "string" ? goal.archivedAt : undefined,
    deletedAt: typeof goal.deletedAt === "string" ? goal.deletedAt : undefined,
  });
  return {
    goals: goalRecords.filter((goal) => !goal.archivedAt && !goal.deletedAt && isWaitingForPerson(goal.status)).length,
    current: goalRecords.filter((goal) => goalBucket(organizationState(goal)) === "current").length,
    history: goalRecords.filter((goal) => goalBucket(organizationState(goal)) === "history").length,
    trash: goalRecords.filter((goal) => goalBucket(organizationState(goal)) === "trash").length,
    proposals: proposals.filter((proposal) => proposal.status === "pending-approval").length,
    approvals: approvals.length,
  };
}
