import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ClarificationAnswerSchema, ClarificationMessageSchema, ClarificationQuestionnaireSchema, FailureDiagnosisSchema, GoalUnderstandingSchema } from "./model";
import { MaintenanceRunSchema, MemoryRecordSchema, PolicySuggestionSchema, RsiOpportunitySchema, RsiPolicySchema, RsiReportSchema, SkillProposalSchema } from "./rsi-model";
import { ProjectScopeSchema, ProjectSummarySchema } from "./project";
import { WorkspaceIdSchema } from "./workspace";

// Read-only snapshot of the goal-agent state that lives beside the daemon home.
// U1 keeps the surface deliberately small: list, inspect, and loop health.
// Approve/build RPCs come later, because they need the session principal (D5).
//
// Every snapshot is Project-scoped. `workspaceId` is required on the input and carries a **Project
// scope** (`project:v1:<project id>`): the management boundary is a Paseo Project, so one snapshot
// covers every Workspace and session that belongs to it. The unscoped "legacy global read" is
// gone — reading every scope's records at once was the dual-read transition, not a supported mode.

/**
 * Scope ownership on a snapshot row. Still optional on the *rows*: a pre-migration record the
 * migration has not mapped carries no owner, and such a record must stay parseable so it remains
 * readable through the migration journal.
 */
const workspaceIdField = WorkspaceIdSchema.optional();

/** Persisted-schema rows extended with the optional owner. */
const RsiReportRowSchema = RsiReportSchema.extend({ workspaceId: workspaceIdField });
const RsiOpportunityRowSchema = RsiOpportunitySchema.extend({ workspaceId: workspaceIdField });
const ProjectMemoryRowSchema = MemoryRecordSchema.extend({ workspaceId: workspaceIdField });
const SkillProposalRowSchema = SkillProposalSchema.extend({ workspaceId: workspaceIdField });
const PolicySuggestionRowSchema = PolicySuggestionSchema.extend({ workspaceId: workspaceIdField });
const MaintenanceRunRowSchema = MaintenanceRunSchema.extend({ workspaceId: workspaceIdField });

export const AcceptanceCriterionSchema = z.object({
  id: z.string(),
  criterion: z.string(),
  kind: z.enum(["objective_gate", "llm_review"]),
  command: z.string().nullable(),
});

export const GoalRowSchema = z.object({
  id: z.string(),
  owner: z.string().nullable(),
  status: z.string(),
  title: z.string(),
  source: z.string().nullable(),
  workspaceId: workspaceIdField,
  acceptance: z.array(AcceptanceCriterionSchema),
  allowPaths: z.array(z.string()),
  forbidPaths: z.array(z.string()),
  mergedSha: z.string().nullable(),
  createdAt: z.string().nullable(),
  specHash: z.string().nullable().default(null),
  specRevision: z.number().default(0),
  pendingSpec: z.unknown().optional(),
  spec: z.unknown().optional(),
  rawInput: z.string().default(""),
  restatement: z.string().nullable().default(null),
  assumptions: z.array(z.string()).default([]),
  clarificationQuestions: z.array(z.string()).default([]),
  clarificationAnswers: z.array(z.string()).default([]),
  clarificationMessages: z.array(ClarificationMessageSchema).default([]),
  questionnaire: ClarificationQuestionnaireSchema.optional(), questionnaireAnswers: z.array(ClarificationAnswerSchema).default([]),
  clarificationPhase: z.enum(["idle", "generating", "answering", "understanding", "ready", "blocked"]).default("idle"),
  goalUnderstanding: GoalUnderstandingSchema.optional(),
  riskLevel: z.enum(["low", "medium", "high"]).default("low"),
  kind: z.enum(["product", "rsi", "maintenance"]).default("product"),
  mergedAt: z.string().nullable().default(null),
  resumeStatus: z.string().nullable().default(null),
  archivedAt: z.string().nullable().default(null),
  deletedAt: z.string().nullable().default(null),
  blockedReason: z.string().nullable().default(null),
  humanStopped: z.boolean().default(false),
  provider: z.string().optional(),
  recoveryRequest: z.object({
    id: z.string(),
    action: z.enum(["continue", "retry-implementation", "retry-verification", "retry-delivery"]),
    sourceRunId: z.string().optional(),
    targetRunId: z.string(),
    requestedAt: z.string(),
    specHash: z.string().optional(),
  }).optional(),
});

export const ProposalRowSchema = z.object({
  id: z.string(),
  owner: z.string().nullable(),
  status: z.string(),
  title: z.string(),
  evidenceKind: z.string(),
  surface: z.string(),
  risk: z.string(),
  evidence: z.array(z.string()),
});

export const GateResultSchema = z.object({
  label: z.string(),
  passed: z.boolean(),
  exitCode: z.number(),
  command: z.string(),
});

export const RunSummarySchema = z.object({
  goalId: z.string(),
  gates: z.array(GateResultSchema),
  rounds: z.array(z.object({ round: z.number(), passed: z.boolean() })),
  gatesPassed: z.boolean(),
  allRoundsPass: z.boolean(),
  stoppedBecause: z.string().nullable(),
});

export const LoopStatusSchema = z.object({
  running: z.boolean(),
  pid: z.number().nullable(),
  lastTickAt: z.string().nullable(),
  lastIntakeAt: z.string().nullable(),
  lastRsiAt: z.string().nullable(),
  builds: z.number(),
  merges: z.number(),
  proposals: z.number(),
});

export const EvidenceRowSchema = z.object({
  id: z.string(), goalId: z.string(), runId: z.string(), kind: z.string(), label: z.string(),
  status: z.enum(["passed", "failed", "not_run"]), summary: z.string(), reason: z.string().nullable().default(null),
  required: z.boolean().default(true), observedSha: z.string().nullable().default(null), criterionId: z.string().optional(),
  command: z.array(z.string()).nullable().default(null),
});
// `ExecutionRow.workspaceId` is the ephemeral Paseo agent Workspace the run executed in —
// NOT the goal-agent Workspace domain id. Executions are scoped through their owning Goal.
export const ExecutionRowSchema = z.object({
  id: z.string(), goalId: z.string(), attempt: z.number(), status: z.string(), baseSha: z.string().nullable().default(null),
  headSha: z.string().nullable().default(null), specHash: z.string().nullable().optional(), worktreePath: z.string().nullable().default(null), workspaceId: z.string().nullable().default(null),
  agentIds: z.array(z.string()).default([]), currentStep: z.string(), startedAt: z.string(), finishedAt: z.string().nullable().default(null), stopReason: z.string().nullable().default(null),
  retryOfRunId: z.string().nullable().default(null),
  recoveryAction: z.enum(["continue", "retry-implementation", "retry-verification", "retry-delivery"]).nullable().default(null),
  automaticRepair: z.literal(true).optional(),
  failureDiagnosis: FailureDiagnosisSchema.optional(),
  repairSummary: z.string().optional(),
  recoveryDeliveryAvailable: z.boolean().nullable().default(null),
  plan: z.array(z.object({ id: z.string(), title: z.string(), outcome: z.string(), dependsOn: z.array(z.string()), acceptanceIds: z.array(z.string()), stopCondition: z.string() })).default([]),
});
export const EventRowSchema = z.object({
  id: z.string(),
  at: z.string(),
  actor: z.enum(["paseo-client", "goal-agent", "system"]),
  action: z.string(),
  goalId: z.string().nullable().default(null),
  result: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
});

export const LessonRowSchema = z.object({
  id: z.string(),
  /** Legacy identity; optional so Workspace-owned lessons stay parseable. */
  projectId: z.string().optional(),
  workspaceId: workspaceIdField,
  rule: z.string(),
  reason: z.string().default(""),
  evidenceRefs: z.array(z.string()).default([]),
  fixRefs: z.array(z.string()).default([]),
  doneRight: z.array(z.string()).default([]),
  seenDates: z.array(z.string()).default([]),
  status: z.enum(["candidate", "promoted", "retired"]).default("candidate"),
});

export const NightlyReportRowSchema = z.object({
  id: z.string(),
  /** Legacy identity; optional so Workspace-owned reports stay parseable. */
  projectId: z.string().optional(),
  workspaceId: workspaceIdField,
  dateKey: z.string(),
  summary: z.string(),
  dream: z.string().default(""),
  lessons: z.array(z.unknown()).default([]),
  doneRight: z.array(z.string()).default([]),
  promotionGoalIds: z.array(z.string()).default([]),
});

export const goalSnapshotRpc = defineRpc({
  name: "goal-agent.snapshot",
  // `workspaceId` is required and carries a Project scope. There is no unscoped snapshot.
  input: z.object({ workspaceId: ProjectScopeSchema }),
  output: z.object({
    home: z.string(),
    /**
     * Display metadata for the scoped Project. Null when the host could not resolve it *and* no
     * local binding exists — an outage must never block reading locally stored history.
     */
    project: ProjectSummarySchema.nullable().default(null),
    goals: z.array(GoalRowSchema),
    proposals: z.array(ProposalRowSchema),
    runs: z.array(RunSummarySchema),
    loop: LoopStatusSchema,
    evidence: z.array(EvidenceRowSchema).default([]),
    executions: z.array(ExecutionRowSchema).default([]),
    lessons: z.array(LessonRowSchema).default([]),
    nightlyReports: z.array(NightlyReportRowSchema).default([]),
    approvals: z.array(z.unknown()).default([]),
    events: z.array(EventRowSchema).default([]),
    rsiReports: z.array(RsiReportRowSchema).default([]),
    opportunities: z.array(RsiOpportunityRowSchema).default([]),
    projectMemories: z.array(ProjectMemoryRowSchema).default([]),
    globalMemories: z.array(MemoryRecordSchema).default([]),
    skillProposals: z.array(SkillProposalRowSchema).default([]),
    policySuggestions: z.array(PolicySuggestionRowSchema).default([]),
    maintenanceRuns: z.array(MaintenanceRunRowSchema).default([]),
    rsiPolicy: RsiPolicySchema.default(RsiPolicySchema.parse({})),
    rsiState: z.object({ nextScanAt: z.string().nullable().default(null), lastStatus: z.string().nullable().default(null), lastMergedAt: z.string().nullable().default(null) }).default({ nextScanAt: null, lastStatus: null, lastMergedAt: null }),
    metrics: z.object({
      builds: z.number(), merges: z.number(), proposals: z.number(), failedRuns: z.number(),
      averageMergeDurationMs: z.number().nullable(), notRunChecks: z.number(), costUsd: z.number().optional(),
    }),
    readAt: z.string(),
  }),
});

export type GoalRow = z.infer<typeof GoalRowSchema>;
export type EvidenceRow = z.infer<typeof EvidenceRowSchema>;
export type ExecutionRow = z.infer<typeof ExecutionRowSchema>;
export type ProposalRow = z.infer<typeof ProposalRowSchema>;
export type RunSummary = z.infer<typeof RunSummarySchema>;
export type LoopStatus = z.infer<typeof LoopStatusSchema>;
export type GoalSnapshot = z.infer<typeof goalSnapshotRpc.output>;
export type EventRow = z.infer<typeof EventRowSchema>;
export type LessonRow = z.infer<typeof LessonRowSchema>;
export type NightlyReportRow = z.infer<typeof NightlyReportRowSchema>;
