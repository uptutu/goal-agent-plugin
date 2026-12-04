import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { EventRow, EvidenceRow, ExecutionRow, GoalSnapshot, LessonRow, NightlyReportRow, ProposalRow, RunSummary } from "../shared/snapshot";
import type { ProjectSummary } from "../shared/project";
import type { ClarificationMessage, ClarificationQuestionnaire, ClarificationAnswer, GoalRecord, GoalUnderstanding, WorkflowRun } from "../shared/model";
import { goalDisplayTitle } from "../shared/goal-title";
import { RsiPolicySchema, type MaintenanceRun, type MemoryRecord, type PolicySuggestion, type RsiOpportunity, type RsiPolicy, type RsiReport, type SkillProposal } from "../shared/rsi-model";
import { DomainError } from "./errors";
import { deliveryEvidenceRun, hasConfirmedDeliveryRecoverySource } from "./goals/recovery-eligibility";

/**
 * The daemon sets PASEO_HOME for plugin processes, so the plugin reads the same
 * state the loop writes without a second copy. Read-only: the console must not
 * be able to mutate the queue behind the gates' back.
 */
import { resolveStateDir } from "./state/store";

function goalHome(override?: string): string {
  return resolveStateDir(override);
}

function readJsonDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      try {
        return [JSON.parse(readFileSync(join(dir, name), "utf8")) as T];
      } catch (error) {
        if (error instanceof SyntaxError) throw new DomainError("STATE_CORRUPT", `Corrupt snapshot record: ${dir}/${name}`);
        throw error;
      }
    });
}

type StoredGoal = {
  id: string;
  owner?: string | null;
  status: string;
  /** Workspace owner; absent on a pre-migration record the Workspace migration has not mapped. */
  workspaceId?: string;
  goalText?: string;
  source?: { kind?: string; number?: number };
  spec?: {
    goal?: string;
    title?: string;
    acceptanceCriteria?: Array<{
      id: string; description: string; kind: "objective_gate" | "red" | "break" | "independent_review" | "real_use";
      command?: string[]; required?: boolean; baselineExpectedExitCode?: number; baselineExpectedOutput?: string;
    }>;
    acceptance_criteria?: Array<{
      id: string;
      criterion: string;
      verification?: { kind?: string; command?: string };
    }>;
    boundaries?: { allow_paths?: string[]; forbid_paths?: string[] };
  };
  mergedSha?: string | null;
  specHash?: string;
  specRevision?: number;
  pendingSpec?: { title?: string } | null;
  rawInput?: string;
  restatement?: string;
  /** Semantic summary of a clarified Goal; the title a person reads. */
  summary?: string;
  assumptions?: string[];
  clarificationQuestions?: string[];
  clarificationAnswers?: string[];
  clarificationMessages?: ClarificationMessage[];
  questionnaire?: ClarificationQuestionnaire;
  questionnaireAnswers?: ClarificationAnswer[];
  clarificationPhase?: "idle" | "generating" | "answering" | "understanding" | "ready" | "blocked";
  goalUnderstanding?: GoalUnderstanding;
  riskLevel?: "low" | "medium" | "high";
  kind?: "product" | "rsi" | "maintenance";
  mergedAt?: string;
  archivedAt?: string;
  deletedAt?: string;
  resumeStatus?: string;
  blockedReason?: string;
  humanStopped?: boolean;
  recoveryRequest?: {
    id: string;
    action: "continue" | "retry-implementation" | "retry-verification" | "retry-delivery";
    sourceRunId?: string;
    targetRunId: string;
    requestedAt: string;
    specHash?: string;
  };
  createdAt?: string;
  provider?: string;
};

type StoredEvidence = {
  goalId: string;
  gates?: Array<{ name?: string; command?: string; acId?: string; exitCode?: number; passed?: boolean }>;
  rounds?: Array<{ round: string; roundIndex?: number; output?: string }>;
  verdict?: {
    gatesPassed?: boolean;
    allRoundsPass?: boolean;
    stoppedBecause?: string;
  };
};

function toRunSummary(evidence: StoredEvidence): RunSummary {
  const gates = (evidence.gates ?? [])
    .filter((gate) => gate.name !== "diff")
    .map((gate) => ({
      label: gate.acId ?? gate.name ?? "gate",
      command: gate.command ?? gate.name ?? "",
      exitCode: gate.exitCode ?? -1,
      passed: gate.passed ?? false,
    }));
  const rounds = (evidence.rounds ?? [])
    .filter((round) => round.round === "verify")
    .map((round) => ({
      round: round.roundIndex ?? 0,
      passed: /结论\s*[:：]\s*PASS/.test(round.output ?? ""),
    }));
  return {
    goalId: evidence.goalId,
    gates,
    rounds,
    gatesPassed: evidence.verdict?.gatesPassed ?? false,
    allRoundsPass: evidence.verdict?.allRoundsPass ?? false,
    stoppedBecause: evidence.verdict?.stoppedBecause ?? null,
  };
}

/** Workspace ownership read off a raw persisted record; absent on unmapped pre-migration records. */
type WorkspaceScoped = { workspaceId?: string };

/** Per-cycle RSI state; records without `workspaceId` remain ownerless. */
type RsiCycleRecord = WorkspaceScoped & { nextScanAt?: string; lastStatus?: string; lastMergedAt?: string };

export type SnapshotOptions = {
  stateDir?: string;
  globalMemoryDir?: string;
  rsiPolicy?: RsiPolicy;
  /**
   * Phase 4: required. Every business collection is filtered to this Workspace; there is no
   * unscoped read. Records the Workspace migration has not mapped carry no owner and therefore
   * appear in no Workspace's snapshot — they stay readable through the migration journal until an
   * operator maps them.
   */
  workspaceId: string;
  /** Project summary echoed into the snapshot for display context; null during a host outage. */
  project?: ProjectSummary | null;
};

export function readSnapshot(options: SnapshotOptions): GoalSnapshot {
  const home = goalHome(options.stateDir);
  if (!home) return {
    home: "", project: options.project ?? null, goals: [], proposals: [], runs: [], evidence: [], executions: [], lessons: [], nightlyReports: [], approvals: [], events: [],
    rsiReports: [], opportunities: [], projectMemories: [], globalMemories: [], skillProposals: [], policySuggestions: [], maintenanceRuns: [], rsiPolicy: options.rsiPolicy ?? RsiPolicySchema.parse({}),
    rsiState: { nextScanAt: null, lastStatus: null, lastMergedAt: null },
    metrics: { builds: 0, merges: 0, proposals: 0, failedRuns: 0, averageMergeDurationMs: null, notRunChecks: 0 },
    loop: { running: false, pid: null, lastTickAt: null, lastIntakeAt: null, lastRsiAt: null, builds: 0, merges: 0, proposals: 0 }, readAt: new Date().toISOString(),
  };

  const scoped = options.workspaceId;

  const goals = readJsonDir<StoredGoal>(join(home, "goals")).map((goal) => ({
    id: goal.id,
    owner: goal.owner ?? null,
    status: goal.status,
    workspaceId: goal.workspaceId,
    title: goalDisplayTitle({
      id: goal.id,
      summary: goal.summary,
      spec: goal.spec,
      pendingSpec: goal.pendingSpec,
      restatement: goal.restatement,
      rawInput: goal.rawInput,
      goalText: goal.goalText,
    }),
    source: goal.source?.kind ? `${goal.source.kind}#${goal.source.number ?? "?"}` : null,
    acceptance: (goal.spec?.acceptance_criteria ?? []).map((criterion) => ({
      id: criterion.id,
      criterion: criterion.criterion,
      kind: criterion.verification?.kind === "llm_review" ? ("llm_review" as const) : ("objective_gate" as const),
      command: criterion.verification?.command ?? null,
    })),
    allowPaths: goal.spec?.boundaries?.allow_paths ?? [],
    forbidPaths: goal.spec?.boundaries?.forbid_paths ?? [],
    mergedSha: goal.mergedSha ?? null,
    createdAt: goal.createdAt ?? null,
    specHash: goal.specHash ?? null,
    specRevision: goal.specRevision ?? 0,
    pendingSpec: goal.pendingSpec,
    spec: goal.spec,
    rawInput: goal.rawInput ?? goal.goalText ?? "",
    restatement: goal.restatement ?? null,
    assumptions: goal.assumptions ?? [],
    clarificationQuestions: goal.clarificationQuestions ?? [],
    clarificationAnswers: goal.clarificationAnswers ?? [],
    clarificationMessages: goal.clarificationMessages ?? [],
    questionnaire: goal.questionnaire, questionnaireAnswers: goal.questionnaireAnswers ?? [],
    clarificationPhase: goal.clarificationPhase ?? "idle",
    goalUnderstanding: goal.goalUnderstanding,
    riskLevel: goal.riskLevel ?? "low",
    kind: goal.kind ?? "product",
    mergedAt: goal.mergedAt ?? null,
    resumeStatus: goal.resumeStatus ?? null,
    archivedAt: goal.archivedAt ?? null,
    deletedAt: goal.deletedAt ?? null,
    blockedReason: goal.blockedReason ?? null,
    humanStopped: goal.humanStopped ?? false,
    provider: goal.provider,
    recoveryRequest: goal.recoveryRequest,
  }));

  // Goals are the ownership root. Goal-owned rows (executions, evidence, legacy run evidence) join
  // through the visible Goal ids; Workspace-owned rows (RSI reports, memories, …) filter on their
  // own `workspaceId`; events check their recorded owner first and only then fall back to their
  // Goal. `ExecutionRow.workspaceId` is the ephemeral Paseo agent Workspace, never a domain filter
  // key.
  const visibleGoals = goals.filter((goal) => goal.workspaceId === scoped);
  const visibleGoalIds = new Set(visibleGoals.map((goal) => goal.id));
  const goalOwnerById = new Map(goals.flatMap((goal) => goal.workspaceId ? [[goal.id, goal.workspaceId] as const] : []));
  const ownedByVisibleGoal = <T extends { goalId?: string | null }>(rows: T[]): T[] =>
    rows.filter((row) => row.goalId != null && visibleGoalIds.has(row.goalId));
  const ownedByWorkspace = <T extends WorkspaceScoped>(rows: T[]): T[] =>
    rows.filter((row) => row.workspaceId === scoped);
  /**
   * Event ownership matches `NightlyRunner.eventOwner`: an explicit `details.workspaceId` wins,
   * and only an event without one falls back to the Workspace of the Goal it references. Legacy
   * `details.projectId` is migration-only data and never claims a colliding Workspace.
   */
  const eventOwner = (event: EventRow): string | undefined => {
    // Raw persisted events predate the `details` default, so read defensively.
    const details: Record<string, unknown> = event.details ?? {};
    const direct = details.workspaceId;
    if (typeof direct === "string" && direct) return direct;
    return event.goalId != null ? goalOwnerById.get(event.goalId) : undefined;
  };
  const ownedEvents = (rows: EventRow[]): EventRow[] =>
    rows.filter((event) => eventOwner(event) === scoped);

  // Legacy proposals and approvals never gained a Workspace owner, so no Workspace-scoped read can
  // claim them. They stay on disk and readable through the migration journal; the schema keeps both
  // arrays so the contract does not change while they exist.
  const proposals: ProposalRow[] = [];

  const runs = ownedByVisibleGoal(readdirSyncRuns(home)).map((evidence) => toRunSummary(evidence));

  const loopStatePath = join(home, "loop", "state.json");
  const loopState = existsSync(loopStatePath)
    ? (JSON.parse(readFileSync(loopStatePath, "utf8")) as Record<string, unknown>)
    : {};
  const pidPath = join(home, "loop", "loop.pid");
  const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) || null : null;
  const running = (() => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  })();

  const evidence = ownedByVisibleGoal(readJsonDir<EvidenceRow>(join(home, "evidence")));
  const effects = ownedByVisibleGoal(readJsonDir<{
    goalId: string;
    kind: string;
    status: string;
    branch?: string;
    sha?: string;
    prNumber?: number;
    reconciliation?: { result?: string };
  }>(join(home, "effects")));
  const recoveryEvidence = readJsonDir<EvidenceRow & { runId: string }>(join(home, "evidence"));
  const recoveryGoals = readJsonDir<StoredGoal>(join(home, "goals")).map(goal => ({
    id: goal.id,
    kind: goal.kind ?? "product",
    spec: goal.spec?.acceptanceCriteria ? {
      acceptanceCriteria: goal.spec.acceptanceCriteria.map(criterion => ({
        id: criterion.id,
        description: criterion.description,
        kind: criterion.kind,
        required: criterion.required ?? true,
        command: criterion.command ?? [],
        expectedExitCode: 0,
        requiredArtifacts: [],
        appliesToPaths: [],
        baselineExpectedExitCode: criterion.baselineExpectedExitCode,
        baselineExpectedOutput: criterion.baselineExpectedOutput,
      })),
    } : undefined,
    acceptance: (goal.spec?.acceptance_criteria ?? []).map(criterion => ({
      id: criterion.id,
      description: criterion.criterion,
      kind: criterion.verification?.kind === "llm_review" ? "independent_review" as const : "objective_gate" as const,
      command: [],
      expectedExitCode: 0,
      requiredArtifacts: [],
      appliesToPaths: [],
      required: true,
    })),
  } as unknown as GoalRecord));
  const storedRuns = ownedByVisibleGoal(readJsonDir<ExecutionRow & WorkflowRun>(join(home, "runs")));
  const executions = storedRuns.map(run => {
    const goal = recoveryGoals.find(item => item.id === run.goalId);
    const evidenceRun = deliveryEvidenceRun(run, storedRuns);
    return {
      ...run,
      specHash: run.specHash ?? null,
      recoveryDeliveryAvailable: Boolean(goal && evidenceRun && hasConfirmedDeliveryRecoverySource(
        goal, run, effects.filter(effect => effect.goalId === run.goalId), recoveryEvidence, true, evidenceRun.id,
      )),
    };
  });
  const lessons = ownedByWorkspace(readJsonDir<LessonRow & WorkspaceScoped>(join(home, "lessons")));
  const nightlyReports = ownedByWorkspace(readJsonDir<NightlyReportRow & WorkspaceScoped>(join(home, "nightly")));
  const events = ownedEvents(readJsonDir<EventRow>(join(home, "events")));
  const approvals: unknown[] = [];

  const rsiReports = ownedByWorkspace(readJsonDir<RsiReport & WorkspaceScoped>(join(home, "rsi-reports")));
  const opportunities = ownedByWorkspace(readJsonDir<RsiOpportunity & WorkspaceScoped>(join(home, "opportunities")));
  const projectMemories = ownedByWorkspace(readJsonDir<MemoryRecord & WorkspaceScoped>(join(home, "memories")));
  // Global memory deliberately stays unscoped: it belongs to no single Workspace.
  const globalMemories = options.globalMemoryDir ? readJsonDir<MemoryRecord>(join(options.globalMemoryDir, "memories")) : [];
  const skillProposals = ownedByWorkspace(readJsonDir<SkillProposal & WorkspaceScoped>(join(home, "skill-proposals")));
  const policySuggestions = ownedByWorkspace(readJsonDir<PolicySuggestion & WorkspaceScoped>(join(home, "policy-suggestions")));
  const maintenanceRuns = ownedByWorkspace(readJsonDir<MaintenanceRun & WorkspaceScoped>(join(home, "maintenance-runs")));

  const rsiState = workspaceRsiState(home, scoped);

  return {
    home,
    project: options.project ?? null,
    goals: visibleGoals,
    proposals,
    runs,
    evidence,
    executions,
    lessons,
    nightlyReports,
    approvals,
    events,
    rsiReports,
    opportunities,
    projectMemories,
    globalMemories,
    skillProposals,
    policySuggestions,
    maintenanceRuns,
    rsiPolicy: options.rsiPolicy ?? RsiPolicySchema.parse({}),
    rsiState,
    // Metrics come from the filtered records: the daemon-global loop counters are meaningless
    // per Workspace, and no Workspace-owned proposals exist.
    metrics: {
      builds: executions.length,
      merges: visibleGoals.filter((goal) => goal.mergedSha != null).length,
      proposals: 0,
      failedRuns: executions.filter((run) => ["failed", "verification-failed", "review-failed"].includes(run.status)).length,
      averageMergeDurationMs: null, notRunChecks: evidence.filter((item) => item.status === "not_run").length,
    },
    loop: {
      running,
      pid,
      lastTickAt: (loopState.lastTickAt as string) ?? null,
      lastIntakeAt: (loopState.lastIntakeAt as string) ?? null,
      lastRsiAt: (loopState.lastRsiAt as string) ?? null,
      builds: Number(loopState.builds ?? 0),
      merges: Number(loopState.merges ?? 0),
      proposals: Number(loopState.proposals ?? 0),
    },
    readAt: new Date().toISOString(),
  };
}

/**
 * Workspace RSI state from the per-cycle `rsi-cycles` collection, matched only on the explicit
 * `workspaceId`. The legacy single-project `rsi` collection and unmapped `projectId` cycles have no
 * Workspace owner, so neither can speak for a Workspace.
 */
function workspaceRsiState(home: string, workspaceId: string) {
  const cycles = readJsonDir<RsiCycleRecord>(join(home, "rsi-cycles"));
  const cycle = cycles.find((record) => record.workspaceId === workspaceId) ?? {};
  return { nextScanAt: cycle.nextScanAt ?? null, lastStatus: cycle.lastStatus ?? null, lastMergedAt: cycle.lastMergedAt ?? null };
}

function readdirSyncRuns(home: string): StoredEvidence[] {
  const dir = join(home, "goal-runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const path = join(dir, entry.name, "evidence.json");
      if (!existsSync(path)) return [];
      try {
        return [JSON.parse(readFileSync(path, "utf8")) as StoredEvidence];
      } catch (error) {
        if (error instanceof SyntaxError) throw new DomainError("STATE_CORRUPT", `Corrupt legacy run evidence: ${path}`);
        throw error;
      }
    });
}
