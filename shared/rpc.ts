import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ClarificationAnswerSchema, GoalRecoveryActionSchema, GoalSpecSchema } from "./model";
import { ProjectScopeSchema } from "./project";

const id = z.string().min(1);
const safeRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
/**
 * Every Goal RPC is Project-scoped: the server proves ownership before any mutation.
 *
 * The field name stays `workspaceId` for wire compatibility, but the value is a **Project scope**
 * (`project:v1:<project id>`). The schema enforces the prefix, so a client that still sends a
 * Paseo Workspace ID fails at the contract boundary instead of reaching the ownership check.
 */
const scoped = { workspaceId: ProjectScopeSchema };
export const goalCreateRpc = defineRpc({
  name: "goal-agent.goal.create", input: z.object({ ...scoped, rawInput: z.string().min(1), provider: z.string().min(1).optional(), source: z.object({ kind: z.enum(["manual", "issue", "document"]), url: z.string().optional() }).optional() }), output: z.unknown(),
});
export const goalRetryClarificationRpc = defineRpc({
  name: "goal-agent.goal.retry-clarification", input: z.object({ ...scoped, goalId: id, provider: z.string().min(1) }), output: z.unknown(),
});
export const goalAnswerRpc = defineRpc({ name: "goal-agent.goal.answer", input: z.object({ ...scoped, goalId: id, answer: z.string().min(1) }), output: z.unknown() });
export const goalQuestionnaireDraftRpc = defineRpc({ name: "goal-agent.goal.questionnaire-draft", input: z.object({ ...scoped, goalId: id, answers: z.array(ClarificationAnswerSchema).max(12) }), output: z.unknown() });
export const goalQuestionnaireRpc = defineRpc({ name: "goal-agent.goal.questionnaire", input: z.object({ ...scoped, goalId: id, answers: z.array(ClarificationAnswerSchema).min(1).max(12) }), output: z.unknown() });
export const goalConfirmRpc = defineRpc({ name: "goal-agent.goal.confirm", input: z.object({ ...scoped, goalId: id, spec: GoalSpecSchema, restatement: z.string().trim().min(1).optional(), assumptions: z.array(z.string()).optional() }), output: z.unknown() });
export const goalActionRpc = defineRpc({ name: "goal-agent.goal.action", input: z.object({ ...scoped, goalId: id, action: z.enum(["pause", "resume", "cancel", "reject", "request-changes", "archive", "trash", "restore"]) }), output: z.unknown() });
export const goalProposeRpc = defineRpc({ name: "goal-agent.goal.propose", input: z.object({ ...scoped, goalId: id, spec: GoalSpecSchema }), output: z.unknown() });
export const riskApprovalRpc = defineRpc({ name: "goal-agent.goal.approve-risk", input: z.object({ ...scoped, goalId: id, decision: z.enum(["approve", "reject"]), reason: z.string().min(1) }), output: z.unknown() });
export const goalRecoveryRpc = defineRpc({
  name: "goal-agent.goal.recover",
  input: z.object({ ...scoped, goalId: id, action: GoalRecoveryActionSchema, requestId: safeRequestId, sourceRunId: id.optional() }),
  output: z.unknown(),
});
