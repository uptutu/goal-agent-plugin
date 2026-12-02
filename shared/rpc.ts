import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ClarificationAnswerSchema, GoalSpecSchema } from "./model";

const id = z.string().min(1);
/** Every Goal RPC is Workspace-scoped: the server proves ownership before any mutation. */
const scoped = { workspaceId: id };
export const goalCreateRpc = defineRpc({
  name: "goal-agent.goal.create", input: z.object({ ...scoped, rawInput: z.string().min(1), source: z.object({ kind: z.enum(["manual", "issue", "document"]), url: z.string().optional() }).optional() }), output: z.unknown(),
});
export const goalAnswerRpc = defineRpc({ name: "goal-agent.goal.answer", input: z.object({ ...scoped, goalId: id, answer: z.string().min(1) }), output: z.unknown() });
export const goalQuestionnaireDraftRpc = defineRpc({ name: "goal-agent.goal.questionnaire-draft", input: z.object({ ...scoped, goalId: id, answers: z.array(ClarificationAnswerSchema).max(12) }), output: z.unknown() });
export const goalQuestionnaireRpc = defineRpc({ name: "goal-agent.goal.questionnaire", input: z.object({ ...scoped, goalId: id, answers: z.array(ClarificationAnswerSchema).min(1).max(12) }), output: z.unknown() });
export const goalConfirmRpc = defineRpc({ name: "goal-agent.goal.confirm", input: z.object({ ...scoped, goalId: id, spec: GoalSpecSchema, restatement: z.string().trim().min(1).optional(), assumptions: z.array(z.string()).optional() }), output: z.unknown() });
export const goalActionRpc = defineRpc({ name: "goal-agent.goal.action", input: z.object({ ...scoped, goalId: id, action: z.enum(["pause", "resume", "cancel", "reject", "request-changes"]) }), output: z.unknown() });
export const goalProposeRpc = defineRpc({ name: "goal-agent.goal.propose", input: z.object({ ...scoped, goalId: id, spec: GoalSpecSchema }), output: z.unknown() });
export const riskApprovalRpc = defineRpc({ name: "goal-agent.goal.approve-risk", input: z.object({ ...scoped, goalId: id, decision: z.enum(["approve", "reject"]), reason: z.string().min(1) }), output: z.unknown() });
