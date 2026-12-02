import { randomUUID } from "node:crypto";
import { goalOwnerId, type GoalRecord, type GoalSpec } from "../../shared/model";
import { RsiReportSchema, rsiOwnerId, type RsiOpportunity, type RsiPolicy, type RsiReport, type RsiTrigger } from "../../shared/rsi-model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { GoalService } from "../goals/service";
import { StateStore } from "../state/store";
import type { AnalysisEngine, AnalysisMode } from "./analysis";
import { OpportunityService, type OpportunityEvent } from "./opportunities";
import { evaluateAutoExecution } from "./policy";

/** The opportunity stage a Goal status describes. */
function targetStage(status: string): "executing" | "verifying" | "merged" | "invalid" | undefined {
  if (status === "running") return "executing";
  if (["verifying", "reviewing", "pr-open", "merging"].includes(status)) return "verifying";
  if (status === "merged") return "merged";
  if (["failed", "blocked", "canceled", "rejected"].includes(status)) return "invalid";
  return undefined;
}

/**
 * The order of the opportunity stages. A stage without a rank — a proposal, a deferral, a
 * rejection — cannot be advanced, and the synchronisation leaves it alone.
 */
function stageRank(status: RsiOpportunity["status"]): number {
  if (status === "approved") return 0;
  if (status === "executing") return 1;
  if (status === "verifying") return 2;
  if (status === "merged") return 3;
  return -1;
}

/** The next legal step of an opportunity on its way to the stage a Goal describes. */
function nextStageEvent(opportunity: RsiOpportunity, goalId: string): OpportunityEvent | undefined {
  if (opportunity.status === "approved") return { type: "start", goalId };
  if (opportunity.status === "executing") return { type: "verify" };
  if (opportunity.status === "verifying") return { type: "merge", goalId };
  return undefined;
}

export type ProjectRsiServiceOptions = {
  store: StateStore; goals: GoalService; analysis: AnalysisEngine; opportunities: OpportunityService; policy: RsiPolicy | (() => RsiPolicy);
  headSha?: () => Promise<string>; analysisMode?: AnalysisMode; trustedCommands?: string[][]; now?: () => string; onGoalCreated?: (goal: GoalRecord) => Promise<void>;
};

export class ProjectRsiService {
  private now: () => string;
  constructor(private options: ProjectRsiServiceOptions) { this.now = options.now ?? (() => new Date().toISOString()); }

  async executeOpportunity(opportunity: RsiOpportunity, actor: "paseo-client" | "goal-agent" = "goal-agent"): Promise<GoalRecord> {
    const current = await this.options.opportunities.get(opportunity.id);
    // The opportunity may already have a Goal. The handoff can be interrupted between the link
    // and the confirmation, and the Goal is then stranded in `clarifying`: it waits for a
    // confirmation that never comes and never runs. The handoff is continued instead of
    // returning the stranded Goal.
    if (current.goalId) return this.completeHandoff(current, current.goalId, actor);
    if (current.status === "proposed") await this.options.opportunities.transition(current.id, { type: "approve", actor, reason: "Approved opportunity handoff" }, actor);
    if (!["approved", "executing"].includes(current.status)) throw new Error(`Opportunity ${current.status} is not approved for execution`);
    // Auto-implemented Goals inherit the opportunity's own Workspace owner; a legacy record
    // with no owner at all must never create work.
    const owner = rsiOwnerId(current);
    if (!owner) throw new DomainError("INVALID_INPUT", `Opportunity ${current.id} has no workspace owner`);
    const goal = await this.options.goals.create({ workspaceId: owner, rawInput: `${current.title}\n${current.summary}\nEvidence: ${current.evidence.map((item) => item.ref).join(", ")}`, source: { kind: "manual" } }, actor);
    // The opportunity learns which Goal it became before anything else happens. A crash between
    // the Goal and the handoff would otherwise leave the opportunity without a Goal, and the
    // outcome of that Goal could never be synchronised back into the RSI record.
    await this.options.opportunities.transition(current.id, { type: "link", goalId: goal.id }, actor);
    return this.completeHandoff(current, goal.id, actor);
  }

  /**
   * Drives a linked Goal from `clarifying` to a confirmed Goal, and the opportunity with it.
   *
   * The handoff is idempotent. A Goal that already left `clarifying` is not confirmed again —
   * the confirmation of an unchanged specification is refused — and the opportunity only has to
   * catch up with the stage the Goal is in.
   */
  private async completeHandoff(current: RsiOpportunity, goalId: string, actor: "paseo-client" | "goal-agent"): Promise<GoalRecord> {
    const spec: GoalSpec = {
      title: current.title, problem: current.summary, desiredOutcome: current.title,
      nonGoals: ["Do not expand beyond the opportunity evidence and paths"], users: [], constraints: ["Preserve public contracts and existing behavior outside the reported issue"],
      acceptanceCriteria: current.acceptance, allowedPaths: current.paths, forbiddenPaths: [],
      requiredEvidence: current.evidence.map((item) => item.ref), manualApprovalTriggers: [],
    };
    let goal = await this.options.goals.get(goalId);
    if (goal.status === "clarifying") goal = await this.options.goals.propose(goal.id, spec);
    if (goal.status === "awaiting-confirmation") {
      const confirmed = await this.options.goals.confirm(goal.id, spec, actor, `Opportunity ${current.id} approved for execution`);
      const rsiGoal = { ...confirmed, kind: "rsi" as const, parentGoalId: rsiOwnerId(current) };
      await this.options.store.write("goals", confirmed.id, rsiGoal);
      await this.options.opportunities.transition(current.id, { type: "start", goalId: confirmed.id }, actor);
      await this.options.onGoalCreated?.(rsiGoal);
      return rsiGoal;
    }
    // The Goal already left the handoff, so it is not confirmed again. The opportunity only has
    // to catch up with the Goal it became. A Goal that was stopped by a person does not make the
    // opportunity execute: it stays where it is, and the outcome synchronisation decides.
    if (current.status === "approved" && !["rejected", "canceled", "failed", "blocked"].includes(goal.status)) {
      await this.options.opportunities.transition(current.id, { type: "start", goalId: goal.id }, actor);
    }
    return goal;
  }

  async reconcileGoal(goalId: string, status: string): Promise<void> {
    const goal = await this.options.store.read<GoalRecord>("goals", goalId);
    if (!goal?.workspaceId) return;
    const opportunity = (await this.options.store.list<RsiOpportunity>("opportunities"))
      .find((item) => item.goalId === goalId && rsiOwnerId(item) === goal.workspaceId);
    if (!opportunity) return;
    const updated = await this.synchronize(opportunity, goalId, status);
    if (!updated) return;
    const reports = (await this.options.store.list<RsiReport>("rsi-reports")).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
    for (const report of reports.filter((item) => item.opportunityIds.includes(opportunity.id)).slice(0, 1)) {
      await this.options.store.write("rsi-reports", report.id, { ...report, opportunities: report.opportunities.map((item) => item.id === updated.id ? updated : item) });
    }
  }

  /**
   * Synchronises an opportunity with the outcome of its Goal.
   *
   * The synchronisation is idempotent and advances one legal step at a time, so a Goal that
   * skipped a stage — merged before the opportunity ever reached `verifying`, or failed before
   * it reached `executing` — still leaves the opportunity in the stage the outcome describes. A
   * repeated call after a restart changes nothing and writes no event.
   */
  private async synchronize(opportunity: RsiOpportunity, goalId: string, status: string): Promise<RsiOpportunity | null> {
    const target = targetStage(status);
    if (!target) return opportunity;
    try {
      if (target === "invalid") {
        if (!["executing", "verifying"].includes(opportunity.status)) return opportunity;
        return await this.options.opportunities.transition(opportunity.id, { type: "invalidate", reason: `Goal ${goalId} entered ${status}` });
      }
      let current = opportunity;
      while (stageRank(current.status) < stageRank(target)) {
        const event = nextStageEvent(current, goalId);
        if (!event) return current;
        current = await this.options.opportunities.transition(current.id, event);
      }
      return current;
    } catch (error) {
      // The RSI record never decides the fate of the Goal it belongs to: a synchronisation that
      // cannot be applied is reported and the Goal keeps running.
      await this.options.store.appendEvent({
        schemaVersion: 1, id: randomUUID(), at: this.now(), actor: "goal-agent", action: "rsi.opportunity.sync.failed",
        goalId, result: "unknown", details: { status, reason: String(error) },
      });
      return opportunity;
    }
  }

  async scan(workspace: ProjectConfig, trigger: RsiTrigger, goals: GoalRecord[]): Promise<RsiReport> {
    const startedAt = this.now();
    const fallbackId = `rsi_report_${randomUUID()}`;
    // Goals are filtered before analysis and before auto-execution handoff: only the selected
    // Workspace's Goals are scanned, and auto-implementation inherits the same Workspace.
    const scopedGoals = goals.filter((goal) => goalOwnerId(goal) === workspace.scope);
    try {
      const policy = typeof this.options.policy === "function" ? this.options.policy() : this.options.policy;
      const analysisMode = this.options.analysisMode ?? "git";
      const headSha = analysisMode === "git" ? await this.options.headSha?.() : undefined;
      if (analysisMode === "git" && !headSha) throw new DomainError("EFFECT_UNKNOWN", "Could not read the Workspace Git baseline");
      const analyzed = await this.options.analysis.run({ workspace, trigger, goals: scopedGoals, budget: policy, headSha, analysisMode });
      const persisted: RsiOpportunity[] = [];
      for (const candidate of analyzed.opportunities) {
        // Defensive scope guard: cross-Workspace candidates are never persisted or executed.
        if (rsiOwnerId(candidate) !== workspace.scope) continue;
        const result = await this.options.opportunities.create({ ...candidate, workspaceId: workspace.scope });
        persisted.push(result.opportunity);
      }
      let report = RsiReportSchema.parse({
        ...analyzed, id: analyzed.id || fallbackId, workspaceId: workspace.scope, opportunityIds: persisted.map((item) => item.id), opportunities: persisted,
        finishedAt: this.now(), nextScanAt: new Date(Date.parse(this.now()) + workspace.rsiCooldownMinutes * 60_000).toISOString(),
      });
      await this.options.store.write("rsi-reports", report.id, report);
      const eligible = [...persisted].filter((item) => ["discovered", "triaged", "proposed", "deferred"].includes(item.status)).sort((a, b) => b.score - a.score);
      for (const candidate of eligible) {
        const triaged = await this.options.opportunities.transition(candidate.id, { type: "triage" }).catch(() => candidate);
        // Directory snapshots are deliberately read-only: persist and propose evidence-backed
        // opportunities, but never approve or auto-execute them without a Git baseline/worktree.
        if (analysisMode === "directory") {
          if (triaged.status === "triaged") await this.options.opportunities.transition(triaged.id, { type: "propose" }).catch(() => {});
          continue;
        }
        const revalidated = await this.options.opportunities.revalidate(triaged, { headSha: headSha!, goalRevision: triaged.goalRevision });
        const decision = evaluateAutoExecution({ workspace, opportunity: revalidated, policy, headSha: headSha!, budgetRemaining: report.status === "complete", trustedCommands: this.options.trustedCommands ?? [] });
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
        schemaVersion: 1, id: fallbackId, workspaceId: workspace.scope, trigger, status: "failed", scope: [workspace.repoPath],
        dimensions: [], opportunityIds: [], opportunities: [], unavailable: [String(error)], exclusions: [], unresolvedQuestions: [],
        nextScanAt: new Date(Date.parse(this.now()) + workspace.rsiCooldownMinutes * 60_000).toISOString(), startedAt, finishedAt: this.now(),
      });
      await this.options.store.write("rsi-reports", report.id, report);
      throw error;
    }
  }
}
