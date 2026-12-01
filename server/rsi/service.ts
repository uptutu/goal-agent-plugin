import { randomUUID } from "node:crypto";
import type { GoalRecord, GoalSpec, ProjectConfig } from "../../shared/model";
import { RsiReportSchema, type RsiOpportunity, type RsiPolicy, type RsiReport, type RsiTrigger } from "../../shared/rsi-model";
import { GoalService } from "../goals/service";
import { StateStore } from "../state/store";
import type { AnalysisEngine } from "./analysis";
import { OpportunityService } from "./opportunities";
import { evaluateAutoExecution } from "./policy";

export type ProjectRsiServiceOptions = {
  store: StateStore; goals: GoalService; analysis: AnalysisEngine; opportunities: OpportunityService; policy: RsiPolicy | (() => RsiPolicy);
  headSha: () => Promise<string>; trustedCommands?: string[][]; now?: () => string; onGoalCreated?: (goal: GoalRecord) => Promise<void>;
};

export class ProjectRsiService {
  private now: () => string;
  constructor(private options: ProjectRsiServiceOptions) { this.now = options.now ?? (() => new Date().toISOString()); }

  async executeOpportunity(opportunity: RsiOpportunity, actor: "paseo-client" | "goal-agent" = "goal-agent"): Promise<GoalRecord> {
    const current = await this.options.opportunities.get(opportunity.id);
    if (current.goalId) return this.options.goals.get(current.goalId);
    if (current.status === "proposed") await this.options.opportunities.transition(current.id, { type: "approve", actor, reason: "Approved opportunity handoff" }, actor);
    if (!["approved", "executing"].includes(current.status)) throw new Error(`Opportunity ${current.status} is not approved for execution`);
    const spec: GoalSpec = {
      title: current.title, problem: current.summary, desiredOutcome: current.title,
      nonGoals: ["Do not expand beyond the opportunity evidence and paths"], users: [], constraints: ["Preserve public contracts and existing behavior outside the reported issue"],
      acceptanceCriteria: current.acceptance, allowedPaths: current.paths, forbiddenPaths: [],
      requiredEvidence: current.evidence.map((item) => item.ref), manualApprovalTriggers: [],
    };
    const goal = await this.options.goals.create({ projectId: current.projectId, rawInput: `${current.title}\n${current.summary}\nEvidence: ${current.evidence.map((item) => item.ref).join(", ")}`, source: { kind: "manual" } }, actor);
    await this.options.goals.propose(goal.id, spec);
    const confirmed = await this.options.goals.confirm(goal.id, spec, actor, `Opportunity ${current.id} approved for execution`);
    const rsiGoal = { ...confirmed, kind: "rsi" as const, parentGoalId: current.projectId };
    await this.options.store.write("goals", confirmed.id, rsiGoal);
    await this.options.opportunities.transition(current.id, { type: "start", goalId: confirmed.id }, actor);
    await this.options.onGoalCreated?.(rsiGoal);
    return rsiGoal;
  }

  async reconcileGoal(goalId: string, status: string): Promise<void> {
    const opportunity = (await this.options.store.list<RsiOpportunity>("opportunities")).find((item) => item.goalId === goalId);
    if (!opportunity) return;
    if (status === "verifying" && opportunity.status === "executing") await this.options.opportunities.transition(opportunity.id, { type: "verify" });
    else if (status === "merged" && opportunity.status === "verifying") await this.options.opportunities.transition(opportunity.id, { type: "merge", goalId });
    else if (["failed", "blocked", "canceled", "rejected"].includes(status) && ["executing", "verifying"].includes(opportunity.status)) await this.options.opportunities.transition(opportunity.id, { type: "invalidate", reason: `Goal ${goalId} entered ${status}` });
    const updated = await this.options.opportunities.get(opportunity.id);
    const reports = (await this.options.store.list<RsiReport>("rsi-reports")).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
    for (const report of reports.filter((item) => item.opportunityIds.includes(opportunity.id)).slice(0, 1)) {
      await this.options.store.write("rsi-reports", report.id, { ...report, opportunities: report.opportunities.map((item) => item.id === updated.id ? updated : item) });
    }
  }

  async scan(project: ProjectConfig, trigger: RsiTrigger, goals: GoalRecord[]): Promise<RsiReport> {
    const startedAt = this.now();
    const fallbackId = `rsi_report_${randomUUID()}`;
    try {
      const policy = typeof this.options.policy === "function" ? this.options.policy() : this.options.policy;
      const headSha = await this.options.headSha();
      const analyzed = await this.options.analysis.run({ project, trigger, goals, budget: policy, headSha });
      const persisted: RsiOpportunity[] = [];
      for (const candidate of analyzed.opportunities) {
        const result = await this.options.opportunities.create(candidate);
        persisted.push(result.opportunity);
      }
      let report = RsiReportSchema.parse({
        ...analyzed, id: analyzed.id || fallbackId, projectId: project.id, opportunityIds: persisted.map((item) => item.id), opportunities: persisted,
        finishedAt: this.now(), nextScanAt: new Date(Date.parse(this.now()) + project.rsiCooldownMinutes * 60_000).toISOString(),
      });
      await this.options.store.write("rsi-reports", report.id, report);
      const eligible = [...persisted].filter((item) => ["discovered", "triaged", "proposed", "deferred"].includes(item.status)).sort((a, b) => b.score - a.score);
      for (const candidate of eligible) {
        const triaged = await this.options.opportunities.transition(candidate.id, { type: "triage" }).catch(() => candidate);
        const revalidated = await this.options.opportunities.revalidate(triaged, { headSha, goalRevision: triaged.goalRevision });
        const decision = evaluateAutoExecution({ project, opportunity: revalidated, policy, headSha, budgetRemaining: report.status === "complete", trustedCommands: this.options.trustedCommands ?? [] });
        if (!decision.allowed) {
          if (revalidated.status === "triaged") await this.options.opportunities.transition(revalidated.id, { type: "propose" }).catch(() => {});
          continue;
        }
        await this.options.opportunities.transition(revalidated.id, { type: "approve", actor: "goal-agent", reason: decision.reason }, "goal-agent");
        await this.executeOpportunity(revalidated, "goal-agent");
        break;
      }
      const refreshed = (await this.options.store.list<RsiOpportunity>("opportunities")).filter((item) => report.opportunityIds.includes(item.id));
      report = { ...report, opportunities: refreshed, opportunityIds: refreshed.map((item) => item.id) };
      await this.options.store.write("rsi-reports", report.id, report);
      return report;
    } catch (error) {
      const report = RsiReportSchema.parse({
        schemaVersion: 1, id: fallbackId, projectId: project.id, trigger, status: "failed", scope: [project.repoPath],
        dimensions: [], opportunityIds: [], opportunities: [], unavailable: [String(error)], exclusions: [], unresolvedQuestions: [],
        nextScanAt: new Date(Date.parse(this.now()) + project.rsiCooldownMinutes * 60_000).toISOString(), startedAt, finishedAt: this.now(),
      });
      await this.options.store.write("rsi-reports", report.id, report);
      throw error;
    }
  }
}
