import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ProjectScopeSchema } from "./project";
import { MemoryScopeSchema } from "./rsi-model";

export const DeliveryEvidenceStatusSchema = z.enum(["passed", "failed", "not_run"]);
export type DeliveryEvidenceStatus = z.infer<typeof DeliveryEvidenceStatusSchema>;

export const DeliveryStepStatusSchema = z.enum(["passed", "failed", "not_run", "unknown"]);
export type DeliveryStepStatus = z.infer<typeof DeliveryStepStatusSchema>;

export const DeliveryEffectStatusSchema = z.enum(["pending", "confirmed", "unknown", "failed", "not_run"]);
export type DeliveryEffectStatus = z.infer<typeof DeliveryEffectStatusSchema>;

export const DeliveryRequirementSchema = z.object({
  revision: z.number().int().nullable(),
  hash: z.string().nullable(),
  title: z.string().nullable(),
});
export type DeliveryRequirement = z.infer<typeof DeliveryRequirementSchema>;

export const DeliveryRunSchema = z.object({
  id: z.string().min(1),
  attempt: z.number().int(),
  status: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  baseSha: z.string().nullable(),
  headSha: z.string().nullable(),
  specHash: z.string().nullable().optional(),
});
export type DeliveryRun = z.infer<typeof DeliveryRunSchema>;

export const DeliveryCriterionSchema = z.object({
  criterionId: z.string().min(1),
  description: z.string(),
  kind: z.string(),
  required: z.boolean(),
  status: DeliveryEvidenceStatusSchema,
  evidenceId: z.string().nullable(),
  evidenceStatus: DeliveryEvidenceStatusSchema.nullable(),
  observedSha: z.string().nullable(),
  reason: z.string().min(1),
});
export type DeliveryCriterion = z.infer<typeof DeliveryCriterionSchema>;

export const DeliveryReviewEntrySchema = z.object({
  evidenceId: z.string().min(1),
  criterionId: z.string().nullable(),
  status: DeliveryEvidenceStatusSchema,
  observedSha: z.string().nullable(),
  counted: z.boolean(),
  reason: z.string().min(1),
});
export type DeliveryReviewEntry = z.infer<typeof DeliveryReviewEntrySchema>;

export const DeliveryReviewSchema = z.object({
  status: DeliveryEvidenceStatusSchema,
  evidenceId: z.string().nullable(),
  observedSha: z.string().nullable(),
  reason: z.string().min(1),
  entries: z.array(DeliveryReviewEntrySchema),
});
export type DeliveryReview = z.infer<typeof DeliveryReviewSchema>;

export const DeliveryEffectSchema = z.object({
  kind: z.enum(["push", "pr", "merge"]),
  status: DeliveryEffectStatusSchema,
  branch: z.string().nullable(),
  prNumber: z.number().nullable(),
  sha: z.string().nullable(),
  matchesHead: z.boolean().nullable(),
  reason: z.string().min(1),
});
export type DeliveryEffect = z.infer<typeof DeliveryEffectSchema>;

export const DeliveryGateSchema = z.object({
  id: z.string().min(1),
  status: DeliveryStepStatusSchema,
  reason: z.string().min(1),
});
export type DeliveryGate = z.infer<typeof DeliveryGateSchema>;

export const DeliveryUnevaluatedGateSchema = z.object({
  id: z.string().min(1),
  reason: z.string().min(1),
});
export type DeliveryUnevaluatedGate = z.infer<typeof DeliveryUnevaluatedGateSchema>;

export const DeliveryOverallSchema = z.object({
  status: z.enum(["merged", "pr_open", "in_progress", "not_started"]),
  reason: z.string().min(1),
  blockingGates: z.array(z.string()),
});
export type DeliveryOverall = z.infer<typeof DeliveryOverallSchema>;

export const DeliveryUnsupportedStageSchema = z.object({
  status: z.literal("not_run"),
  reason: z.string().min(1),
});
export type DeliveryUnsupportedStage = z.infer<typeof DeliveryUnsupportedStageSchema>;

export const DeliveryMemoryOutcomeSchema = z.enum(["passed", "failed", "not_run"]);
export type DeliveryMemoryOutcome = z.infer<typeof DeliveryMemoryOutcomeSchema>;

export const DeliveryMemoryUsageSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  runId: z.string().min(1),
  goalId: z.string().min(1),
  workspaceId: z.string().min(1),
  memoryId: z.string().min(1),
  memoryScope: MemoryScopeSchema,
  memoryVersion: z.number().int().positive(),
  goalSpecHash: z.string().optional(),
  selectedAt: z.iso.datetime(),
  outcome: DeliveryMemoryOutcomeSchema.optional(),
  outcomeHeadSha: z.string().optional(),
  outcomeEvidenceIds: z.array(z.string()).optional(),
  evaluatedAt: z.iso.datetime().optional(),
  outcomeReason: z.string().optional(),
  attribution: z.literal("co-occurrence").default("co-occurrence"),
});
export type DeliveryMemoryUsage = z.infer<typeof DeliveryMemoryUsageSchema>;

export const DeliveryMemoryEntrySchema = z.object({
  memoryId: z.string().min(1),
  memoryScope: MemoryScopeSchema,
  memoryVersion: z.number().int().positive(),
  selected: z.boolean(),
  outcome: DeliveryMemoryOutcomeSchema,
  outcomeHeadSha: z.string().nullable(),
  outcomeEvidenceIds: z.array(z.string()),
  evaluatedAt: z.string().nullable(),
  attribution: z.literal("co-occurrence"),
  reason: z.string().min(1),
});
export type DeliveryMemoryEntry = z.infer<typeof DeliveryMemoryEntrySchema>;

export const DeliveryMemorySchema = z.object({
  status: DeliveryEvidenceStatusSchema,
  attribution: z.literal("co-occurrence"),
  entries: z.array(DeliveryMemoryEntrySchema),
  reason: z.string().min(1),
});
export type DeliveryMemory = z.infer<typeof DeliveryMemorySchema>;

export const DeliveryReportSchema = z.object({
  goalId: z.string().min(1),
  scope: ProjectScopeSchema,
  goalStatus: z.string(),
  requirement: DeliveryRequirementSchema,
  run: DeliveryRunSchema.nullable(),
  headSha: z.string().nullable(),
  acceptance: z.array(DeliveryCriterionSchema),
  review: DeliveryReviewSchema,
  delivery: z.object({
    push: DeliveryEffectSchema,
    pullRequest: DeliveryEffectSchema,
    merge: DeliveryEffectSchema,
  }),
  deployment: DeliveryUnsupportedStageSchema,
  operation: DeliveryUnsupportedStageSchema,
  memory: DeliveryMemorySchema,
  gates: z.array(DeliveryGateSchema),
  notEvaluatedGates: z.array(DeliveryUnevaluatedGateSchema),
  overall: DeliveryOverallSchema,
});
export type DeliveryReport = z.infer<typeof DeliveryReportSchema>;

export const DEPLOYMENT_UNSUPPORTED_REASON =
  "Deployment is not supported by the goal-agent delivery pipeline: the recorded merge is a source change, not a deployment.";

export const OPERATION_UNSUPPORTED_REASON =
  "Operation after a deployment is not supported by the goal-agent delivery pipeline: no operational observation is recorded.";

export const deliveryReportRpc = defineRpc({
  name: "goal-agent.goal.delivery",
  input: z.object({ workspaceId: ProjectScopeSchema, goalId: z.string().min(1) }),
  output: DeliveryReportSchema,
});
