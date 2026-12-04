import { z } from "zod";

const iso = z.iso.datetime();
const shortId = z.string().min(1);

export const RsiDimensionSchema = z.enum(["security", "performance", "logic", "goal-progress", "feature", "architecture", "dependencies"]);
export type RsiDimension = z.infer<typeof RsiDimensionSchema>;
export const RsiTriggerSchema = z.enum(["incremental", "weekly", "daily-security", "manual"]);
export type RsiTrigger = z.infer<typeof RsiTriggerSchema>;
export const RsiOpportunityStatusSchema = z.enum(["discovered", "triaged", "proposed", "approved", "executing", "verifying", "merged", "deferred", "rejected", "duplicate", "invalid"]);
export type RsiOpportunityStatus = z.infer<typeof RsiOpportunityStatusSchema>;
export const RsiOpportunityTypeSchema = z.enum(["security", "performance", "logic", "maintenance", "architecture", "dependency", "feature"]);
export type RsiOpportunityType = z.infer<typeof RsiOpportunityTypeSchema>;

export const RsiPolicySchema = z.object({
  enabled: z.boolean().default(false),
  allowedOpportunityTypes: z.array(RsiOpportunityTypeSchema).default([]),
  allowedPaths: z.array(z.string()).default([]),
  maxRisk: z.enum(["low", "medium", "high"]).default("low"),
  allowLogicFixes: z.boolean().default(false),
  maxAutoImplementationsPerCycle: z.number().int().min(0).max(1).default(1),
  maxAgentCallsPerScan: z.number().int().min(1).max(50).default(7),
  maxScanDurationMs: z.number().int().positive().default(600000),
  requireRegressionTestForLogicFix: z.boolean().default(true),
});
export type RsiPolicy = z.infer<typeof RsiPolicySchema>;

/** Partial policy patch: omitted fields stay absent so the server can merge before defaulting. */
export const RsiPolicyPatchSchema = z.object({
  enabled: z.boolean().optional(),
  allowedOpportunityTypes: z.array(RsiOpportunityTypeSchema).optional(),
  allowedPaths: z.array(z.string()).optional(),
  maxRisk: z.enum(["low", "medium", "high"]).optional(),
  allowLogicFixes: z.boolean().optional(),
  maxAutoImplementationsPerCycle: z.number().int().min(0).max(1).optional(),
  maxAgentCallsPerScan: z.number().int().min(1).max(50).optional(),
  maxScanDurationMs: z.number().int().positive().optional(),
  requireRegressionTestForLogicFix: z.boolean().optional(),
});
export type RsiPolicyPatch = z.infer<typeof RsiPolicyPatchSchema>;

export const RsiAcceptanceCriterionSchema = z.object({
  id: z.string().min(1), description: z.string().min(1),
  kind: z.enum(["objective_gate", "red", "break", "independent_review", "real_use"]),
  command: z.array(z.string()).nullable().default([]), expectedExitCode: z.number().default(0),
  baselineExpectedExitCode: z.number().int().positive().optional(),
  baselineExpectedOutput: z.string().regex(/\S/).optional(),
  requiredArtifacts: z.array(z.string()).default([]), appliesToPaths: z.array(z.string()).default([]), required: z.boolean().default(true),
});
export type RsiAcceptanceCriterion = z.infer<typeof RsiAcceptanceCriterionSchema>;

export const RsiFindingKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,159}$/i);

export const RsiOpportunitySchema = z.object({
  schemaVersion: z.literal(1), id: shortId,
  /** Workspace owner; absent on pre-migration records that only carry the legacy `projectId`. */
  workspaceId: shortId.optional(),
  /** Legacy project identity. Kept optional so pre-migration records stay parseable. */
  projectId: shortId.optional(), dimension: RsiDimensionSchema,
  type: RsiOpportunityTypeSchema, title: z.string().min(1), summary: z.string().min(1),
  status: RsiOpportunityStatusSchema.default("discovered"), goalId: shortId.optional(),
  evidence: z.array(z.object({ kind: z.string(), ref: z.string(), summary: z.string() })).min(1),
  suggestedAcceptance: z.array(z.string()).default([]), acceptance: z.array(RsiAcceptanceCriterionSchema).default([]), paths: z.array(z.string()).default([]),
  risk: z.enum(["low", "medium", "high"]).default("medium"), confidence: z.number().min(0).max(1),
  value: z.number().min(0).max(1), urgency: z.number().min(0).max(1), effort: z.number().min(0).max(1),
  goalAlignment: z.number().min(0).max(1), dependencies: z.array(shortId).default([]),
  baselineSha: z.string().optional(), sourceGoalId: shortId.optional(), goalRevision: z.number().optional(), evidenceAt: iso,
  findingKey: RsiFindingKeySchema.optional(),
  fingerprint: z.string(), score: z.number().default(0), scoreBreakdown: z.record(z.string(), z.number()).default({}),
  duplicateOf: shortId.optional(), revalidationRequired: z.boolean().default(false),
  decisionReason: z.string().optional(), approvedBy: z.enum(["goal-agent", "paseo-client"]).optional(),
  createdBy: z.enum(["goal-agent", "paseo-client"]).default("goal-agent"),
  createdAt: iso, updatedAt: iso,
});
export type RsiOpportunity = z.infer<typeof RsiOpportunitySchema>;

export function rsiFindingKey(record: Pick<RsiOpportunity, "id" | "findingKey">): string {
  return record.findingKey ?? `legacy:${record.id}`;
}

/** Runtime RSI ownership; legacy `projectId` is migration-only and never a Workspace identity. */
export function rsiOwnerId(record: { workspaceId?: string; projectId?: string }): string | undefined {
  return record.workspaceId;
}

export const RsiReportSchema = z.object({
  schemaVersion: z.literal(1), id: shortId,
  /** Workspace owner; absent on pre-migration records that only carry the legacy `projectId`. */
  workspaceId: shortId.optional(),
  /** Legacy project identity. Kept optional so pre-migration records stay parseable. */
  projectId: shortId.optional(), trigger: RsiTriggerSchema,
  status: z.enum(["complete", "incomplete", "failed"]), scope: z.array(z.string()).default([]),
  dimensions: z.array(z.object({ dimension: RsiDimensionSchema, summary: z.string(), status: z.enum(["complete", "incomplete", "failed", "skipped"]).optional(), unavailable: z.array(z.string()).default([]) })).default([]),
  opportunityIds: z.array(shortId).default([]), opportunities: z.array(RsiOpportunitySchema).default([]), unavailable: z.array(z.string()).default([]),
  exclusions: z.array(z.string()).default([]), unresolvedQuestions: z.array(z.string()).default([]), nextScanAt: iso.optional(), costUsd: z.number().nonnegative().optional(), tokenUsage: z.object({ input: z.number().optional(), output: z.number().optional() }).optional(),
  budgetUsed: z.object({ agentCalls: z.number(), durationMs: z.number() }).default({ agentCalls: 0, durationMs: 0 }),
  noActionReason: z.string().optional(), startedAt: iso, finishedAt: iso,
});
export type RsiReport = z.infer<typeof RsiReportSchema>;

export const MemoryScopeSchema = z.enum(["project", "global-candidate", "global"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export const MemoryRecordSchema = z.object({
  schemaVersion: z.literal(1), id: shortId, scope: MemoryScopeSchema,
  /** Workspace owner of project memory; absent on pre-migration records that only carry the legacy `projectId`. Global memory has no single Workspace. */
  workspaceId: shortId.optional(),
  /** Legacy project identity. Kept optional so pre-migration records stay parseable. */
  projectId: shortId.optional(),
  rule: z.string().min(1), reason: z.string().min(1), evidenceRefs: z.array(z.string()).default([]),
  fixRefs: z.array(z.string()).default([]), seenDates: z.array(z.string()).default([]),
  /** Source Workspace IDs that produced this memory; global promotion requires at least two distinct ones. */
  projects: z.array(shortId).default([]), confidence: z.number().min(0).max(1).default(0.5),
  status: z.enum(["candidate", "active", "conflicted", "deprecated", "deleted"]).default("candidate"),
  version: z.number().int().positive().default(1), tags: z.array(z.string()).default([]),
  sourceMemoryIds: z.array(shortId).default([]), usageCount: z.number().int().nonnegative().default(0),
  lastUsedAt: iso.optional(), createdAt: iso, updatedAt: iso,
});
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

/** Runtime memory ownership; legacy `projectId` is migration-only and never a Workspace identity. */
export function memoryOwnerId(record: { workspaceId?: string; projectId?: string }): string | undefined {
  return record.workspaceId;
}

export const SkillProposalSchema = z.object({
  schemaVersion: z.literal(1), id: shortId,
  /** Workspace owner; absent on pre-migration records that only carry the legacy `projectId`. */
  workspaceId: shortId.optional(),
  /** Legacy project identity. Kept optional so pre-migration records stay parseable. */
  projectId: shortId.optional(), sourceMemoryIds: z.array(shortId),
  title: z.string(), rationale: z.string(), content: z.string(), status: z.enum(["awaiting-approval", "approved", "rejected", "installed"]).default("awaiting-approval"),
  createdAt: iso, updatedAt: iso,
});
export type SkillProposal = z.infer<typeof SkillProposalSchema>;

export const PolicySuggestionSchema = z.object({
  schemaVersion: z.literal(1), id: shortId,
  /** Workspace owner; absent on pre-migration records that only carry the legacy `projectId`. */
  workspaceId: shortId.optional(),
  /** Legacy project identity. Kept optional so pre-migration records stay parseable. */
  projectId: shortId.optional(), metricEvidence: z.array(z.string()),
  proposedChange: z.record(z.string(), z.unknown()), expectedImpact: z.string(), risk: z.enum(["low", "medium", "high"]),
  status: z.enum(["proposed", "approved", "rejected", "applied"]).default("proposed"), createdAt: iso, updatedAt: iso,
});
export type PolicySuggestion = z.infer<typeof PolicySuggestionSchema>;

export const MaintenanceRunSchema = z.object({
  schemaVersion: z.literal(1), id: shortId,
  /** Workspace owner; absent on pre-migration records that only carry the legacy `projectId`. */
  workspaceId: shortId.optional(),
  /** Legacy project identity. Kept optional so pre-migration records stay parseable. */
  projectId: shortId.optional(), kind: z.enum(["weekly", "monthly"]),
  dateKey: z.string(), status: z.enum(["complete", "incomplete"]), cleanupCandidates: z.array(shortId).default([]),
  purgedMemoryIds: z.array(shortId).default([]), skillProposalIds: z.array(shortId).default([]), ruleUpgradeGoalIds: z.array(shortId).default([]),
  policySuggestionIds: z.array(shortId).default([]), summary: z.string(), createdAt: iso,
});
export type MaintenanceRun = z.infer<typeof MaintenanceRunSchema>;
