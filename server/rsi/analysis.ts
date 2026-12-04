import { randomUUID } from "node:crypto";
import type { GoalRecord } from "../../shared/model";
import { RsiDimensionSchema, RsiReportSchema, type RsiDimension, type RsiOpportunity, type RsiPolicy, type RsiReport, type RsiTrigger } from "../../shared/rsi-model";
import type { ProjectConfig } from "../../shared/project";

export type DimensionAnalysis = { dimension: RsiDimension; summary: string; opportunities: RsiOpportunity[]; unavailable: string[] };
export type AnalysisMode = "git" | "directory";
export type PriorCoverage = Partial<Record<RsiDimension, string>>;
export type RecentOutcome = { dimension: RsiDimension; opportunityId?: string; title: string; status: string; reason?: string; mergeSha?: string };
type KnownFinding = Pick<RsiOpportunity, "id" | "findingKey" | "dimension" | "title" | "summary" | "paths" | "evidence">;
export type AnalyzeDimensionInput = { workspace: ProjectConfig; trigger: RsiTrigger; since?: string; goals: GoalRecord[]; dimension: RsiDimension; budget: Pick<RsiPolicy, "maxAgentCallsPerScan" | "maxScanDurationMs">; headSha?: string; analysisMode?: AnalysisMode; recentOutcomes?: RecentOutcome[]; knownFindings?: KnownFinding[]; signal: AbortSignal };
export type RunAnalysisInput = { workspace: ProjectConfig; trigger: RsiTrigger; since?: string; goals: GoalRecord[]; budget?: Partial<RsiPolicy>; headSha?: string; analysisMode?: AnalysisMode; priorCoverage?: PriorCoverage; recentOutcomes?: RecentOutcome[]; knownFindings?: KnownFinding[] };

const dimensions = RsiDimensionSchema.options;
const dailySecurityDimensions = ["security", "dependencies"] as const;
const recentOutcomeLimit = 5;

function lastAttempt(coverage: PriorCoverage | undefined, dimension: RsiDimension): number {
  const timestamp = Date.parse(coverage?.[dimension] ?? "");
  return Number.isFinite(timestamp) ? timestamp : Number.MIN_SAFE_INTEGER;
}

export class AnalysisEngine {
  private now: () => string;
  constructor(private options: { analyzeDimension: (input: AnalyzeDimensionInput) => Promise<DimensionAnalysis>; now?: () => string }) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async run(input: RunAnalysisInput): Promise<RsiReport> {
    const started = Date.now();
    const startedAt = this.now();
    const budget = {
      maxAgentCallsPerScan: input.budget?.maxAgentCallsPerScan ?? input.workspace.rsiPolicy.maxAgentCallsPerScan,
      maxScanDurationMs: input.budget?.maxScanDurationMs ?? input.workspace.rsiPolicy.maxScanDurationMs,
    };
    const scheduled = [...(input.trigger === "daily-security" ? dailySecurityDimensions : dimensions)]
      .sort((left, right) => lastAttempt(input.priorCoverage, left) - lastAttempt(input.priorCoverage, right));
    const reports: RsiReport["dimensions"] = [];
    const opportunities: RsiOpportunity[] = [];
    let agentCalls = 0;
    let providerFailures = 0;
    const controller = new AbortController();
    const deadlineError = new Error("Absolute scan deadline reached");
    const deadlineReached = new Promise<Error>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(deadlineError), { once: true });
    });
    const deadline = setTimeout(() => controller.abort(), budget.maxScanDurationMs);
    const isPastDeadline = () => controller.signal.aborted || Date.now() - started >= budget.maxScanDurationMs;
    try {
      for (const dimension of scheduled) {
        let skipped: string | undefined;
        if (isPastDeadline()) skipped = "budget: absolute scan deadline reached";
        else if (agentCalls >= budget.maxAgentCallsPerScan) skipped = `budget: agent-call limit ${budget.maxAgentCallsPerScan} reached`;
        if (skipped) {
          reports.push({ dimension, status: "skipped", summary: "Analysis skipped", unavailable: [skipped] });
          continue;
        }

        agentCalls++;
        try {
          const recentOutcomes = input.recentOutcomes?.filter((outcome) => outcome.dimension === dimension).slice(0, recentOutcomeLimit);
          const knownFindings = input.knownFindings?.filter(finding => finding.dimension === dimension).slice(0, 15);
          const result = await Promise.race([this.options.analyzeDimension({
            workspace: input.workspace, trigger: input.trigger, since: input.since, goals: input.goals,
            dimension, budget, headSha: input.headSha, analysisMode: input.analysisMode, recentOutcomes, knownFindings, signal: controller.signal,
          }), deadlineReached]);
          if (result instanceof Error || isPastDeadline()) throw deadlineError;
          reports.push({ dimension, status: result.unavailable.length ? "incomplete" : "complete", summary: result.summary, unavailable: result.unavailable });
          opportunities.push(...result.opportunities);
        } catch (error) {
          const timedOut = isPastDeadline();
          if (timedOut) controller.abort();
          else providerFailures++;
          reports.push({ dimension, status: "failed", summary: "Analysis failed", unavailable: [String(timedOut ? deadlineError : error)] });
        }
      }
    } finally {
      clearTimeout(deadline);
    }
    const unavailable = reports.flatMap(({ dimension, unavailable }) => unavailable.map((item) => `${dimension}: ${item}`));
    const failed = agentCalls > 0 && providerFailures === agentCalls;
    const finishedAt = this.now();
    return RsiReportSchema.parse({
      schemaVersion: 1, id: `rsi_report_${randomUUID()}`, workspaceId: input.workspace.scope, trigger: input.trigger,
      status: failed ? "failed" : unavailable.length ? "incomplete" : "complete", scope: [input.workspace.repoPath, ...(input.since ? [`since:${input.since}`] : [])],
      dimensions: reports, opportunityIds: opportunities.map((item) => item.id), opportunities, unavailable,
      budgetUsed: { agentCalls, durationMs: Date.now() - started },
      noActionReason: failed || opportunities.length ? undefined : "No opportunity with sufficient evidence was found in the scanned scope",
      startedAt, finishedAt,
    });
  }
}
