import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { EventRow, EvidenceRow, ExecutionRow, GoalSnapshot, LessonRow, NightlyReportRow, RunSummary } from "../shared/snapshot";
import type { ClarificationMessage, ClarificationQuestionnaire, ClarificationAnswer, GoalUnderstanding } from "../shared/model";
import { RsiPolicySchema, type MaintenanceRun, type MemoryRecord, type PolicySuggestion, type RsiOpportunity, type RsiPolicy, type RsiReport, type SkillProposal } from "../shared/rsi-model";
import { DomainError } from "./errors";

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
  goalText?: string;
  source?: { kind?: string; number?: number };
  spec?: {
    goal?: string;
    title?: string;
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
  pendingSpec?: unknown;
  rawInput?: string;
  restatement?: string;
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
  resumeStatus?: string;
  blockedReason?: string;
  humanStopped?: boolean;
  createdAt?: string;
};

type StoredProposal = {
  id: string;
  owner?: string | null;
  status: string;
  proposal: {
    title: string;
    risk: string;
    evidenceKind: string;
    evidence: string[];
    impact?: { surface?: string };
  };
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

export function readSnapshot(options: { stateDir?: string; globalMemoryDir?: string; rsiPolicy?: RsiPolicy } = {}): GoalSnapshot {
  const home = goalHome(options.stateDir);
  if (!home) return {
    home: "", projectId: "project_1", goals: [], proposals: [], runs: [], evidence: [], executions: [], lessons: [], nightlyReports: [], approvals: [], events: [],
    rsiReports: [], opportunities: [], projectMemories: [], globalMemories: [], skillProposals: [], policySuggestions: [], maintenanceRuns: [], rsiPolicy: options.rsiPolicy ?? RsiPolicySchema.parse({}),
    rsiState: { nextScanAt: null, lastStatus: null, lastMergedAt: null },
    metrics: { builds: 0, merges: 0, proposals: 0, failedRuns: 0, averageMergeDurationMs: null, notRunChecks: 0 },
    loop: { running: false, pid: null, lastTickAt: null, lastIntakeAt: null, lastRsiAt: null, builds: 0, merges: 0, proposals: 0 }, readAt: new Date().toISOString(),
  };

  const goals = readJsonDir<StoredGoal>(join(home, "goals")).map((goal) => ({
    id: goal.id,
    owner: goal.owner ?? null,
    status: goal.status,
    title: goal.spec?.goal ?? goal.spec?.title ?? goal.goalText ?? goal.id,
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
    blockedReason: goal.blockedReason ?? null,
    humanStopped: goal.humanStopped ?? false,
  }));

  const proposals = readJsonDir<StoredProposal>(join(home, "proposals")).map((proposal) => ({
    id: proposal.id,
    owner: proposal.owner ?? null,
    status: proposal.status,
    title: proposal.proposal.title,
    evidenceKind: proposal.proposal.evidenceKind,
    surface: proposal.proposal.impact?.surface ?? "unknown",
    risk: proposal.proposal.risk,
    evidence: proposal.proposal.evidence ?? [],
  }));

  const runs = readdirSyncRuns(home).map((evidence) => toRunSummary(evidence));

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

  const evidence = readJsonDir<EvidenceRow>(join(home, "evidence"));
  const executions = readJsonDir<ExecutionRow>(join(home, "runs"));
  const lessons = readJsonDir<LessonRow>(join(home, "lessons"));
  const nightlyReports = readJsonDir<NightlyReportRow>(join(home, "nightly"));
  const events = readJsonDir<EventRow>(join(home, "events"));
  const approvals = readJsonDir<unknown>(join(home, "approvals"));
  const rsiRecords = readJsonDir<{ nextScanAt?: string; lastStatus?: string; lastMergedAt?: string }>(join(home, "rsi"));
  const currentRsi = rsiRecords.sort((a, b) => (b.nextScanAt ?? "").localeCompare(a.nextScanAt ?? ""))[0] ?? {};

  const projects = readJsonDir<{ id: string }>(join(home, "projects"));
  const rsiReports = readJsonDir<RsiReport>(join(home, "rsi-reports"));
  const opportunities = readJsonDir<RsiOpportunity>(join(home, "opportunities"));
  const projectMemories = readJsonDir<MemoryRecord>(join(home, "memories"));
  const globalMemories = options.globalMemoryDir ? readJsonDir<MemoryRecord>(join(options.globalMemoryDir, "memories")) : [];
  const skillProposals = readJsonDir<SkillProposal>(join(home, "skill-proposals"));
  const policySuggestions = readJsonDir<PolicySuggestion>(join(home, "policy-suggestions"));
  const maintenanceRuns = readJsonDir<MaintenanceRun>(join(home, "maintenance-runs"));

  return {
    home,
    projectId: projects[0]?.id ?? "project_1",
    goals,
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
    rsiState: { nextScanAt: currentRsi.nextScanAt ?? null, lastStatus: currentRsi.lastStatus ?? null, lastMergedAt: currentRsi.lastMergedAt ?? null },
    metrics: {
      builds: Number(loopState.builds ?? 0), merges: Number(loopState.merges ?? 0), proposals: Number(loopState.proposals ?? 0),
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
