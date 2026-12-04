import { z } from "zod";
import { WorkspaceIdSchema } from "./workspace";
import { MemoryScopeSchema } from "./rsi-model";

const iso = z.iso.datetime();
export const GoalStatusSchema = z.enum([
  "draft", "clarifying", "awaiting-confirmation", "approved", "planning", "ready", "running",
  "verifying", "reviewing", "pr-open", "merging", "merged", "rsi-cooldown",
  "rejected", "blocked", "failed", "paused", "canceled",
]);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;
export const GoalKindSchema = z.enum(["product", "rsi", "maintenance"]);
export const GoalSourceSchema = z.object({ kind: z.enum(["manual", "issue", "document"]), url: z.string().optional() });
export type GoalSource = z.infer<typeof GoalSourceSchema>;
export const AcceptanceCriterionSchema = z.object({
  id: z.string().min(1), description: z.string().min(1),
  kind: z.enum(["objective_gate", "red", "break", "independent_review", "real_use"]),
  command: z.array(z.string()).nullable().default([]), expectedExitCode: z.number().default(0),
  baselineExpectedExitCode: z.number().int().positive().optional(),
  baselineExpectedOutput: z.string().regex(/\S/).optional(),
  requiredArtifacts: z.array(z.string()).default([]), appliesToPaths: z.array(z.string()).default([]),
  required: z.boolean().default(true),
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;
export const GoalSpecSchema = z.object({
  title: z.string().min(1), problem: z.string().min(1), desiredOutcome: z.string().min(1),
  nonGoals: z.array(z.string()), users: z.array(z.string()), constraints: z.array(z.string()),
  acceptanceCriteria: z.array(AcceptanceCriterionSchema).min(1),
  allowedPaths: z.array(z.string()), forbiddenPaths: z.array(z.string()),
  requiredEvidence: z.array(z.string()), manualApprovalTriggers: z.array(z.string()),
});
export type GoalSpec = z.infer<typeof GoalSpecSchema>;
export const ClarificationOptionSchema = z.object({
  id: z.string().min(1), label: z.string().min(1),
  benefits: z.string().min(1), costs: z.string().min(1), risks: z.string().min(1),
});
export type ClarificationOption = z.infer<typeof ClarificationOptionSchema>;
export const ClarificationQuestionSchema = z.object({
  id: z.string().min(1), title: z.string().min(1), firstPrinciples: z.string().min(1),
  decisionImpact: z.string().min(1), kind: z.enum(["single", "multiple", "text"]),
  options: z.array(ClarificationOptionSchema).min(2), recommendedOptionId: z.string().nullable(),
  recommendationReason: z.string().min(1), reversibility: z.enum(["easy", "moderate", "hard"]),
  required: z.boolean().default(true),
}).refine((question) => question.recommendedOptionId === null || question.options.some((option) => option.id === question.recommendedOptionId), {
  message: "Recommended option must reference an existing option",
});
export type ClarificationQuestion = z.infer<typeof ClarificationQuestionSchema>;
export const ClarificationQuestionnaireSchema = z.object({
  schemaVersion: z.literal(1), questions: z.array(ClarificationQuestionSchema).min(1).max(12),
});
export type ClarificationQuestionnaire = z.infer<typeof ClarificationQuestionnaireSchema>;
export const ClarificationAnswerSchema = z.object({
  questionId: z.string().min(1), selectedOptionIds: z.array(z.string()).default([]),
  customResponse: z.string().default(""), skipped: z.boolean().default(false),
});
export type ClarificationAnswer = z.infer<typeof ClarificationAnswerSchema>;
export const GoalUnderstandingSchema = z.object({
  restatement: z.string().min(1), spec: GoalSpecSchema, assumptions: z.array(z.string()),
});
export type GoalUnderstanding = z.infer<typeof GoalUnderstandingSchema>;
export const GoalRecoveryActionSchema = z.enum(["continue", "retry-implementation", "retry-verification", "retry-delivery"]);
export type GoalRecoveryAction = z.infer<typeof GoalRecoveryActionSchema>;
export const GoalRecoveryRequestSchema = z.object({
  id: z.string().min(1),
  action: GoalRecoveryActionSchema,
  sourceRunId: z.string().optional(),
  targetRunId: z.string().min(1),
  requestedAt: iso,
  specHash: z.string().optional(),
  automaticRepair: z.literal(true).optional(),
});
export type GoalRecoveryRequest = z.infer<typeof GoalRecoveryRequestSchema>;
export const ClarificationMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "agent"]),
  text: z.string().min(1),
  at: iso,
  specRevision: z.number().default(0),
});
export type ClarificationMessage = z.infer<typeof ClarificationMessageSchema>;
export const GoalRecordV1Schema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  /** Legacy project identity. Kept required on v1 so pre-migration records stay parseable. */
  projectId: z.string(),
  /** Migration-backfilled owner; absent means the Goal is still legacy-global. */
  workspaceId: WorkspaceIdSchema.optional(),
  revision: z.number().default(0),
  parentGoalId: z.string().optional(), kind: GoalKindSchema.default("product"), source: GoalSourceSchema.optional(),
  /** Optional provider/model override; absent means follow the owning Project policy. */
  provider: z.string().min(1).optional(),
  status: GoalStatusSchema, rawInput: z.string(), spec: GoalSpecSchema.optional(), specRevision: z.number().default(0),
  specHash: z.string().optional(), acceptance: z.array(AcceptanceCriterionSchema).default([]),
  boundaries: z.object({ allowPaths: z.array(z.string()), forbidPaths: z.array(z.string()) }).default({ allowPaths: [], forbidPaths: [] }),
  riskLevel: z.enum(["low", "medium", "high"]).default("low"), createdBy: z.string().default("paseo-client"),
  createdAt: iso, confirmedAt: iso.optional(), pausedAt: iso.optional(), blockedReason: z.string().optional(),
  archivedAt: iso.optional(), deletedAt: iso.optional(),
  organizationTransition: z.object({
    id: z.string().min(1),
    action: z.enum(["archive", "trash", "restore"]),
    at: iso,
    result: z.string().optional(),
  }).optional(),
  stopTransition: z.object({
    id: z.string().min(1),
    action: z.enum(["cancel", "reject"]),
    at: iso,
    result: z.string().optional(),
  }).optional(),
  mergedSha: z.string().optional(), mergedAt: iso.optional(), mergeReadyAt: iso.optional(), humanStopped: z.boolean().default(false),
  resumeStatus: GoalStatusSchema.optional(), pendingSpec: GoalSpecSchema.optional(),
  clarificationAnswers: z.array(z.string()).default([]), lastClarificationAnswer: z.string().optional(),
  clarificationQuestions: z.array(z.string()).default([]), clarificationMessages: z.array(ClarificationMessageSchema).default([]),
  questionnaire: ClarificationQuestionnaireSchema.optional(), questionnaireAnswers: z.array(ClarificationAnswerSchema).default([]),
  clarificationPhase: z.enum(["idle", "generating", "answering", "understanding", "ready", "blocked"]).default("idle"),
  clarificationRequestId: z.string().optional(), goalUnderstanding: GoalUnderstandingSchema.optional(),
  restatement: z.string().optional(), assumptions: z.array(z.string()).default([]),
  /**
   * Semantic summary of the Goal in the user's language, produced by the clarification agent and
   * capped at the display budget. It is the title a person reads; the original request, the
   * restatement and the specification are kept unchanged next to it.
   */
  summary: z.string().optional(),
  /** This maintenance Goal initializes the project workflow within its confirmed canonical spec. */
  workflowBootstrap: z.boolean().optional(),
  riskApproval: z.object({
    decision: z.enum(["approve", "reject"]),
    reason: z.string(),
    at: iso,
    lockSnapshot: z.object({
      executionId: z.string(), goalId: z.string(), step: z.string(), leaseExpiresAt: iso,
      status: z.enum(["pending", "confirmed", "failed", "unknown"]),
      nextAttemptAt: iso.optional(),
      note: z.string().optional(),
    }).nullable().optional(),
  }).optional(),
  recoveryRequest: GoalRecoveryRequestSchema.optional(),
  automaticRepairSourceRunId: z.string().optional(),
});
export type GoalRecordV1 = z.infer<typeof GoalRecordV1Schema>;

const goalRecordV2Shape = GoalRecordV1Schema.shape;
export const GoalRecordV2Schema = z.object({
  ...goalRecordV2Shape,
  schemaVersion: z.literal(2),
  /** Retained only so pre-v2 records stay parseable; never written for v2 Goals. */
  projectId: z.string().optional(),
  workspaceId: WorkspaceIdSchema,
});
export type GoalRecordV2 = z.infer<typeof GoalRecordV2Schema>;

/** Goal records: schema v1 (legacy project-scoped) and v2 (Workspace-owned) coexist during the migration window. */
export const GoalRecordSchema = z.discriminatedUnion("schemaVersion", [GoalRecordV1Schema, GoalRecordV2Schema]);
export type GoalRecord = z.infer<typeof GoalRecordSchema>;

/**
 * Runtime Goal ownership. Only an explicit `workspaceId` is authoritative: an unmapped legacy
 * `projectId` is ownerless and must never become a Workspace identity through string equality.
 * Legacy `projectId` resolution belongs exclusively to the migration's explicit mapping.
 */
export function goalOwnerId(goal: GoalRecord): string | undefined {
  return goal.workspaceId;
}
export const RunMemoryTraceEntrySchema = z.object({
  memoryId: z.string().min(1),
  scope: MemoryScopeSchema,
  version: z.number().int().positive(),
});
export type RunMemoryTraceEntry = z.infer<typeof RunMemoryTraceEntrySchema>;
export const RunMemoryTraceSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.array(RunMemoryTraceEntrySchema).max(50).default([]),
});
export type RunMemoryTrace = z.infer<typeof RunMemoryTraceSchema>;
export const FailureDiagnosisSchema = z.object({
  summary: z.string(),
  evidenceIds: z.array(z.string()),
  nextAction: z.enum(["inspect-run", "review-findings", "retry-verification", "reconcile-delivery", "retry-delivery", "retry-implementation"]),
  repairCandidate: z.literal(true).optional(),
});
export type FailureDiagnosis = z.infer<typeof FailureDiagnosisSchema>;
export const WorkflowRunSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), goalId: z.string(), attempt: z.number(), status: z.string(),
  specHash: z.string().optional(),
  baseBranch: z.string().optional(),
  baseSha: z.string().optional(), headSha: z.string().optional(), worktreePath: z.string().optional(),
  verificationEvidenceIds: z.array(z.string()).optional(),
  /** Ephemeral execution Worktree (Paseo Workspace) created for this run. */
  workspaceId: z.string().optional(),
  /** Management Workspace that owns this run; distinct from the ephemeral execution Worktree. Absent on pre-migration runs. */
  ownerWorkspaceId: z.string().optional(),
  agentIds: z.array(z.string()).default([]), currentStep: z.string().default("planning"),
  retryOfRunId: z.string().optional(),
  recoveryAction: GoalRecoveryActionSchema.optional(),
  automaticRepair: z.literal(true).optional(),
  failureDiagnosis: FailureDiagnosisSchema.optional(),
  repairSummary: z.string().optional(),
  startedAt: iso, finishedAt: iso.optional(), stopReason: z.string().optional(),
  plan: z.array(z.object({ id: z.string(), title: z.string(), outcome: z.string(), dependsOn: z.array(z.string()), acceptanceIds: z.array(z.string()), stopCondition: z.string() })).default([]),
  usage: z.object({ inputTokens: z.number().optional(), outputTokens: z.number().optional(), costUsd: z.number().optional() }).optional(),
  memoryTrace: RunMemoryTraceSchema.optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;
export const EvidenceRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), goalId: z.string(), runId: z.string(),
  criterionId: z.string().optional(),
  kind: z.enum(["command", "red", "break", "review", "real_use", "diff", "pr", "screenshot"]),
  label: z.string(), status: z.enum(["passed", "failed", "not_run"]), command: z.array(z.string()).optional(),
  exitCode: z.number().optional(), artifactPath: z.string().optional(), observedSha: z.string().optional(),
  baselineProof: z.object({
    sha: z.string().regex(/^[a-f0-9]{40}$/), exitCode: z.number().int().positive(), matchedOutput: z.string().regex(/\S/),
  }).optional(),
  createdAt: iso, summary: z.string(), reason: z.string().optional(), required: z.boolean().default(true),
});
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;
export const LessonRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(),
  /** Legacy project identity. Kept optional so pre-migration lessons stay parseable. */
  projectId: z.string().optional(),
  /** Workspace owner; absent on pre-migration lessons that only carry the legacy `projectId`. */
  workspaceId: WorkspaceIdSchema.optional(),
  rule: z.string(), reason: z.string(),
  evidenceRefs: z.array(z.string()).default([]), fixRefs: z.array(z.string()).default([]), doneRight: z.array(z.string()).default([]),
  seenDates: z.array(z.string()).default([]), status: z.enum(["candidate", "promoted", "retired"]).default("candidate"),
});
export type LessonRecord = z.infer<typeof LessonRecordSchema>;
/** Runtime lesson ownership; legacy `projectId` is migration-only and never a Workspace identity. */
export function lessonOwnerId(lesson: { workspaceId?: string; projectId?: string }): string | undefined {
  return lesson.workspaceId;
}
/**
 * Legacy single-project configuration. **Migration reads only** — nothing writes this schema or the
 * `projects` collection any more. The Workspace migration still reads persisted records to recover
 * each legacy owner's `repoPath`, which is what it matches against a Paseo Workspace directory, so
 * the shape has to stay parseable until the user confirms every record is mapped. Runtime
 * configuration is `WorkspaceConfig` in `shared/workspace.ts`.
 *
 * @deprecated Read-only during the migration window; use `WorkspaceConfig` for anything new.
 */
export const ProjectConfigSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/), repoPath: z.string(), defaultBranch: z.string(), provider: z.string(), verificationProfile: z.string(),
  automationMode: z.enum(["observe", "propose", "auto-low-risk"]), nightlyTime: z.string(), timezone: z.string(),
  vetoWindowMinutes: z.number().nonnegative(), mergeMethod: z.enum(["squash", "merge", "rebase"]), rsiCooldownMinutes: z.number().positive(),
});
/** @deprecated See `ProjectConfigSchema`; runtime code uses `WorkspaceConfig`. */
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export const StoredEventSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), at: iso, actor: z.enum(["paseo-client", "goal-agent", "system"]),
  action: z.string(), goalId: z.string().optional(), result: z.string(), details: z.record(z.string(), z.unknown()).default({}),
});
export type StoredEvent = z.infer<typeof StoredEventSchema>;
export const EffectSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), goalId: z.string(), kind: z.enum(["push", "pr", "merge"]),
  status: z.enum(["pending", "confirmed", "unknown", "failed"]), branch: z.string().optional(), prNumber: z.number().optional(), sha: z.string().optional(),
  repository: z.string().optional(), mergedAt: iso.optional(), reviewedSha: z.string().optional(),
});
export type Effect = z.infer<typeof EffectSchema>;
export const ExecutionClaimSchema = z.object({ executionId: z.string(), goalId: z.string(), step: z.string(), leaseExpiresAt: iso, status: z.enum(["pending", "confirmed", "failed", "unknown"]).default("pending") });
export type ExecutionClaim = z.infer<typeof ExecutionClaimSchema>;
