import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { goalBucket } from "./goal-organization";

const count = z.number().int().nonnegative();

/** Dedicated read-only Host aggregate; intentionally not an unscoped Workspace snapshot. */
export const goalSidebarCountRpc = defineRpc({
  name: "goal-agent.sidebar-count",
  input: z.object({}).strict(),
  output: z.object({ goals: count, current: count.optional(), history: count.optional(), trash: count.optional(), proposals: count, approvals: count }),
});

export type GoalSidebarCount = z.infer<typeof goalSidebarCountRpc.output>;

/** Goal statuses that need a person, shared by the Host aggregate and client display helpers. */
export function isWaitingForPerson(status: string): boolean {
  return ["awaiting-confirmation", "pending-approval", "blocked"].includes(status);
}

export { goalBucket };
