import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { GoalSpecSchema } from "./model";

const id = z.string().min(1);
export const goalCreateRpc = defineRpc({
  name: "goal-agent.goal.create", input: z.object({ projectId: id, rawInput: z.string().min(1), source: z.object({ kind: z.enum(["manual", "issue", "document"]), url: z.string().optional() }).optional() }), output: z.unknown(),
});
export const goalAnswerRpc = defineRpc({ name: "goal-agent.goal.answer", input: z.object({ goalId: id, answer: z.string().min(1) }), output: z.unknown() });
export const goalConfirmRpc = defineRpc({ name: "goal-agent.goal.confirm", input: z.object({ goalId: id, spec: GoalSpecSchema }), output: z.unknown() });
export const goalActionRpc = defineRpc({ name: "goal-agent.goal.action", input: z.object({ goalId: id, action: z.enum(["pause", "resume", "cancel", "reject", "request-changes"]) }), output: z.unknown() });
export const goalProposeRpc = defineRpc({ name: "goal-agent.goal.propose", input: z.object({ goalId: id, spec: GoalSpecSchema }), output: z.unknown() });
export const riskApprovalRpc = defineRpc({ name: "goal-agent.goal.approve-risk", input: z.object({ goalId: id, decision: z.enum(["approve", "reject"]), reason: z.string().min(1) }), output: z.unknown() });
