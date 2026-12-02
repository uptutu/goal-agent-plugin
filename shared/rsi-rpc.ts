import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkspaceIdSchema } from "./workspace";
import { MemoryScopeSchema } from "./rsi-model";

/**
 * Every RSI RPC is Workspace-scoped: the server proves object ownership through an explicit
 * `workspaceId` before any decision, purge, or scan runs; legacy `projectId` records are ownerless.
 * The one exception inside an otherwise scoped RPC is global memory purge: global memory is Host-level and
 * may be purged from any Workspace, but only with the explicit reason and client confirmation.
 */
const scoped = { workspaceId: WorkspaceIdSchema };

export const rsiScanNowRpc = defineRpc({ name: "goal-agent.rsi.scan-now", input: z.object({ ...scoped, trigger: z.enum(["incremental", "weekly", "daily-security", "manual"]).default("manual") }), output: z.unknown() });
export const rsiOpportunityDecisionRpc = defineRpc({ name: "goal-agent.rsi.opportunity.decision", input: z.object({ ...scoped, opportunityId: z.string().min(1), decision: z.enum(["approve", "reject", "defer"]), reason: z.string().min(1) }), output: z.unknown() });
export const rsiMemoryCaptureRpc = defineRpc({ name: "goal-agent.rsi.memory.capture-correction", input: z.object({ ...scoped, text: z.string().min(1), goalId: z.string().optional() }), output: z.unknown() });
export const rsiMemoryPurgeRpc = defineRpc({ name: "goal-agent.rsi.memory.purge", input: z.object({ ...scoped, memoryId: z.string().min(1), memoryScope: MemoryScopeSchema, reason: z.string().min(1) }), output: z.unknown() });
export const rsiSkillDecisionRpc = defineRpc({ name: "goal-agent.rsi.skill.decision", input: z.object({ ...scoped, skillId: z.string().min(1), decision: z.enum(["approve", "reject"]), reason: z.string().min(1) }), output: z.unknown() });
export const rsiPolicySuggestionDecisionRpc = defineRpc({ name: "goal-agent.rsi.policy-suggestion.decision", input: z.object({ ...scoped, suggestionId: z.string().min(1), decision: z.enum(["approve", "reject"]), reason: z.string().min(1) }), output: z.unknown() });
