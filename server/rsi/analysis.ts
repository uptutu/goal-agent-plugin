import { randomUUID } from "node:crypto";
import type { GoalRecord } from "../../shared/model";
import { RsiDimensionSchema, RsiReportSchema, type RsiDimension, type RsiOpportunity, type RsiPolicy, type RsiReport, type RsiTrigger } from "../../shared/rsi-model";
import type { WorkspaceConfig } from "../../shared/workspace";

export type DimensionAnalysis = { dimension: RsiDimension; summary: string; opportunities: RsiOpportunity[]; unavailable: string[] };
export type AnalysisMode = "git" | "directory";
export type AnalyzeDimensionInput = { workspace: WorkspaceConfig; trigger: RsiTrigger; since?: string; goals: GoalRecord[]; dimension: RsiDimension; budget: Required<Pick<RsiPolicy, "maxAgentCallsPerScan" | "maxScanDurationMs">>; headSha?: string; analysisMode?: AnalysisMode; signal: AbortSignal };
export type RunAnalysisInput = { workspace: WorkspaceConfig; trigger: RsiTrigger; since?: string; goals: GoalRecord[]; budget?: Partial<RsiPolicy>; headSha?: string; analysisMode?: AnalysisMode };

const dimensions = RsiDimensionSchema.options;

export class AnalysisEngine {
  private now: () => string;
  constructor(private options: { analyzeDimension: (input: AnalyzeDimensionInput) => Promise<DimensionAnalysis>; now?: () => string }) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async run(input: RunAnalysisInput): Promise<RsiReport> {
    const started = Date.now();
    const startedAt = this.now();
    const budget = { maxAgentCallsPerScan: input.budget?.maxAgentCallsPerScan ?? 7, maxScanDurationMs: input.budget?.maxScanDurationMs ?? 600000 };
    const reports: RsiReport["dimensions"] = [];
    const opportunities: RsiOpportunity[] = [];
    const unavailable: string[] = [];
    let agentCalls = 0;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), budget.maxScanDurationMs);
    try {
    for (const dimension of input.trigger === "daily-security" ? ["security", "dependencies"] as const : dimensions) {
      if (controller.signal.aborted) {
        unavailable.push("budget: absolute scan deadline reached");
        continue;
      }
      if (agentCalls >= budget.maxAgentCallsPerScan) {
        unavailable.push(`budget: agent-call limit ${budget.maxAgentCallsPerScan} reached before ${dimension}`);
        continue;
      }
      if (Date.now() - started >= budget.maxScanDurationMs) {
        unavailable.push(`budget: duration limit reached before ${dimension}`);
        continue;
      }
      agentCalls++;
      try {
        const deadlineReached = new Promise<never>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Absolute scan deadline reached")), { once: true }));
        const result = await Promise.race([this.options.analyzeDimension({ workspace: input.workspace, trigger: input.trigger, since: input.since, goals: input.goals, dimension, budget, headSha: input.headSha, analysisMode: input.analysisMode, signal: controller.signal }), deadlineReached]);
        reports.push({ dimension, summary: result.summary, unavailable: result.unavailable });
        opportunities.push(...result.opportunities);
        unavailable.push(...result.unavailable.map((item) => `${dimension}: ${item}`));
      } catch (error) {
        reports.push({ dimension, summary: "Analysis failed", unavailable: [String(error)] });
        unavailable.push(`${dimension}: ${String(error)}`);
      }
    }
    } finally {
      clearTimeout(deadline);
    }
    const finishedAt = this.now();
    return RsiReportSchema.parse({
      schemaVersion: 1, id: `rsi_report_${randomUUID()}`, workspaceId: input.workspace.workspaceId, trigger: input.trigger,
      status: unavailable.length ? "incomplete" : "complete", scope: [input.workspace.repoPath, ...(input.since ? [`since:${input.since}`] : [])],
      dimensions: reports, opportunityIds: opportunities.map((item) => item.id), opportunities, unavailable,
      budgetUsed: { agentCalls, durationMs: Date.now() - started },
      noActionReason: opportunities.length ? undefined : "No opportunity with sufficient evidence was found in the scanned scope",
      startedAt, finishedAt,
    });
  }
}
