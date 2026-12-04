import { randomUUID } from "node:crypto";
import { goalOwnerId, type GoalRecord, type GoalSpec, type StoredEvent } from "../../shared/model";
import { RsiReportSchema, rsiOwnerId, type RsiOpportunity, type RsiPolicy, type RsiReport, type RsiTrigger } from "../../shared/rsi-model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { GoalService, rsiGoalId } from "../goals/service";
import { StateStore } from "../state/store";
import type { AnalysisEngine, AnalysisMode, PriorCoverage } from "./analysis";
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
  requireActiveProject?: (workspaceId: string) => Promise<ProjectConfig>;
};

export class ProjectRsiService {
  private now: () => string;
  constructor(private options: ProjectRsiServiceOptions) { this.now = options.now ?? (() => new Date().toISOString()); }

  executeOpportunity(opportunity: RsiOpportunity, actor: "paseo-client" | "goal-agent" = "goal-agent"): Promise<GoalRecord> {
    return this.options.opportunities.withHandoff(opportunity.id, () => this.executeHandoff(opportunity.id, actor));
  }

  private async executeHandoff(opportunityId: string, actor: "paseo-client" | "goal-agent"): Promise<GoalRecord> {
    const current = await this.options.opportunities.get(opportunityId);
    const owner = rsiOwnerId(current);
    if (!owner) throw new DomainError("INVALID_INPUT", `Opportunity ${current.id} has no workspace owner`);
    if (current.goalId && !["approved", "executing"].includes(current.status)) return this.options.goals.get(current.goalId, owner);
    if (!["approved", "executing"].includes(current.status)) throw new DomainError("INVALID_TRANSITION", `Opportunity ${current.status} is not approved for execution`);
    const reserved = rsiGoalId(owner, current.id);
    const goalId = current.goalId ?? reserved;
    const linked = current.goalId ? current : await this.options.opportunities.transition(current.id, { type: "link", goalId }, actor);
    if (goalId === reserved) {
      await this.options.goals.create({
        workspaceId: owner, rawInput: `${current.title}\n${current.summary}\nEvidence: ${current.evidence.map(item => item.ref).join(", ")}`,
        rsi: { opportunityId: current.id, sourceGoalId: current.sourceGoalId, risk: current.risk },
      }, actor);
    }
    return this.completeHandoff(linked, goalId, actor);
  }

  async validateHandoff(opportunity: RsiOpportunity, workspace: ProjectConfig, headSha?: string): Promise<void> {
    if (rsiOwnerId(opportunity) !== workspace.scope) throw new DomainError("NOT_FOUND", `Opportunity not found: ${opportunity.id}`);
    if (workspace.kind !== "git" || workspace.automationMode === "observe") {
      throw new DomainError("INVALID_INPUT", "Opportunity execution requires an active Git project in propose or auto-low-risk mode.");
    }
    if (!headSha || opportunity.revalidationRequired || opportunity.baselineSha !== headSha) {
      throw new DomainError("HEAD_CHANGED", "Opportunity evidence is stale. Scan the current base branch before approval.");
    }
    if (opportunity.sourceGoalId || opportunity.goalRevision !== undefined) {
      const goal = opportunity.sourceGoalId ? await this.options.store.read<GoalRecord>("goals", opportunity.sourceGoalId) : null;
      if (goal?.workspaceId !== workspace.scope || goal.specRevision < 1 || goal.specRevision !== opportunity.goalRevision) {
        throw new DomainError("GOAL_CHANGED", "Opportunity source goal changed. Scan again before approval.");
      }
    }
    if (opportunity.dependencies.length) {
      const dependencies = await this.completedDependencyIds(workspace.scope);
      if (opportunity.dependencies.some(id => !dependencies.has(id))) throw new DomainError("INVALID_INPUT", "Opportunity dependencies have not been merged in this project.");
    }
    if (!hasAcceptanceBoundary(opportunity)) {
      throw new DomainError("INVALID_SPEC", "Opportunity requires a path boundary and acceptance criteria with distinct IDs.");
    }
  }

  async validateExecution(opportunity: RsiOpportunity, workspace: ProjectConfig, headSha: string): Promise<void> {
    await this.validateHandoff(opportunity, workspace, headSha);
    if (opportunity.approvedBy === "paseo-client") return;
    if (!opportunity.approvedBy) {
      const approvals = (await this.options.store.list<StoredEvent>("events")).filter(event =>
        event.action === "rsi.opportunity.approve" && event.details.workspaceId === workspace.scope && event.details.opportunityId === opportunity.id);
      approvals.sort((left, right) => right.at.localeCompare(left.at));
      if (approvals[0]?.actor === "paseo-client") return;
    }
    const completedDependencyIds = await this.completedDependencyIds(workspace.scope);
    const decision = evaluateAutoExecution({
      workspace, policy: workspace.rsiPolicy, opportunity: { ...opportunity, status: "proposed", goalId: undefined },
      headSha, budgetRemaining: true, trustedCommands: this.options.trustedCommands ?? [], completedDependencyIds,
    });
    if (!decision.allowed) throw new DomainError("PERMISSION_REQUIRED", decision.reason);
  }

  private async completedDependencyIds(workspaceId: string): Promise<Set<string>> {
    return new Set((await this.options.store.list<RsiOpportunity>("opportunities"))
      .filter(item => rsiOwnerId(item) === workspaceId && item.status === "merged").map(item => item.id));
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
    const owner = rsiOwnerId(current);
    let goal = await this.options.goals.get(goalId, owner);
    if (goal.status === "clarifying") {
      try {
        goal = await this.options.goals.propose(goal.id, spec);
      } catch (error) {
        if (!(error instanceof DomainError) || !["GOAL_CHANGED", "INVALID_TRANSITION"].includes(error.code)) throw error;
        goal = await this.options.goals.get(goalId, owner);
      }
    }
    let confirmedHere = false;
    if (goal.status === "awaiting-confirmation") {
      const latest = await this.options.opportunities.get(current.id);
      if (latest.status !== "approved" || latest.goalId !== goal.id) return this.options.goals.get(goalId, owner);
      try {
        goal = await this.options.goals.confirm(goal.id, spec, actor, `Opportunity ${current.id} approved for execution`, undefined, {
          opportunityId: current.id, sourceGoalId: current.sourceGoalId, risk: current.risk,
        });
        confirmedHere = true;
      } catch (error) {
        if (!(error instanceof DomainError) || !["GOAL_CHANGED", "INVALID_TRANSITION"].includes(error.code)) throw error;
        goal = await this.options.goals.get(goalId, owner);
        if (goal.status === "awaiting-confirmation") throw error;
      }
    }
    // The Goal already left the handoff, so it is not confirmed again. The opportunity only has
    // to catch up with the Goal it became. A Goal that was stopped by a person does not make the
    // opportunity execute: it stays where it is, and the outcome synchronisation decides.
    if (current.status === "approved" && ["approved", "planning", "ready", "running"].includes(goal.status)) {
      try {
        await this.options.opportunities.transition(current.id, { type: "start", goalId: goal.id }, actor);
      } catch (error) {
        const latest = await this.options.opportunities.get(current.id);
        if (!(error instanceof DomainError) || error.code !== "INVALID_TRANSITION" || latest.goalId !== goal.id || stageRank(latest.status) < stageRank("executing")) throw error;
      }
    }
    if (confirmedHere) await this.options.onGoalCreated?.(goal);
    return goal;
  }

  async reconcileGoal(goalId: string, status: string): Promise<void> {
    const goal = await this.options.store.read<GoalRecord>("goals", goalId);
    if (!goal?.workspaceId || goal.status !== status) return;
    const opportunity = await this.opportunityForGoal(goal);
    if (!opportunity) return;
    const updated = await this.synchronize(opportunity, goal);
    await this.refreshReportOutcomes(new Map([[updated.id, updated]]));
  }

  private async refreshReportOutcomes(updates: Map<string, RsiOpportunity>): Promise<void> {
    if (!updates.size) return;
    const reports = await this.options.store.list<RsiReport>("rsi-reports");
    for (const previous of reports.filter(report => report.opportunityIds.some(id => updates.has(id)))) {
      let current: RsiReport | null = previous;
      while (current) {
        const opportunities = current.opportunities.map(item => {
          const updated = updates.get(item.id);
          if (!updated?.workspaceId || updated.workspaceId !== current?.workspaceId) return item;
          if (item.status === updated.status && item.goalId === updated.goalId && item.decisionReason === updated.decisionReason) return item;
          return { ...item, status: updated.status, goalId: updated.goalId, decisionReason: updated.decisionReason };
        });
        if (opportunities.every((item, index) => item === current?.opportunities[index])) break;
        if (await this.options.store.compareAndSwap<RsiReport>("rsi-reports", current.id,
          stored => JSON.stringify(stored) === JSON.stringify(current), { ...current, opportunities })) break;
        current = await this.options.store.read<RsiReport>("rsi-reports", previous.id);
        for (const id of current?.opportunityIds ?? []) {
          if (updates.has(id)) updates.set(id, await this.options.opportunities.get(id));
        }
      }
    }
  }

  async opportunityForGoal(goal: GoalRecord): Promise<RsiOpportunity | undefined> {
    if (!goal.workspaceId) return;
    return (await this.options.store.list<RsiOpportunity>("opportunities"))
      .find(item => item.goalId === goal.id && rsiOwnerId(item) === goal.workspaceId);
  }

  async reconcileOutcomes(goals: GoalRecord[]): Promise<void> {
    const byId = new Map(goals.map(goal => [goal.id, goal]));
    const updates = new Map<string, RsiOpportunity>();
    for (const opportunity of await this.options.store.list<RsiOpportunity>("opportunities")) {
      if (!opportunity.goalId) continue;
      const goal = byId.get(opportunity.goalId);
      if (!goal?.workspaceId || goal.workspaceId !== rsiOwnerId(opportunity)) continue;
      updates.set(opportunity.id, await this.synchronize(opportunity, goal));
    }
    await this.refreshReportOutcomes(updates);
  }

  /**
   * Synchronises an opportunity with the outcome of its Goal.
   *
   * The synchronisation is idempotent and advances one legal step at a time, so a Goal that
   * skipped a stage — merged before the opportunity ever reached `verifying`, or failed before
   * it reached `executing` — still leaves the opportunity in the stage the outcome describes. A
   * repeated call after a restart changes nothing and writes no event.
   */
  private async synchronize(opportunity: RsiOpportunity, goal: GoalRecord): Promise<RsiOpportunity> {
    const { id: goalId, status } = goal;
    const target = targetStage(status);
    if (!target) return opportunity;
    try {
      if (target === "invalid") {
        if (!["approved", "executing", "verifying"].includes(opportunity.status)) return opportunity;
        return await this.options.opportunities.transition(opportunity.id, { type: "invalidate", reason: goal.blockedReason ?? `Goal ${goalId} entered ${status}` });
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
      await this.reconcileOutcomes(scopedGoals);
      const prior = (await this.options.store.list<RsiReport>("rsi-reports"))
        .filter(item => rsiOwnerId(item) === workspace.scope && (item.trigger === "daily-security") === (trigger === "daily-security"))
        .sort((left, right) => right.finishedAt.localeCompare(left.finishedAt));
      const priorCoverage: PriorCoverage = {};
      for (const previous of prior) {
        for (const { dimension, status } of previous.dimensions) {
          if (status !== "skipped") priorCoverage[dimension] ??= previous.finishedAt;
        }
      }
      const scopedOpportunities = (await this.options.store.list<RsiOpportunity>("opportunities")).filter(item => rsiOwnerId(item) === workspace.scope);
      const goalsById = new Map(scopedGoals.map(goal => [goal.id, goal]));
      const recentOutcomes = scopedOpportunities.filter(item => item.goalId && targetStage(goalsById.get(item.goalId)?.status ?? ""))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 14).map(item => {
          const goal = goalsById.get(item.goalId!)!;
          return { dimension: item.dimension, opportunityId: item.id, title: item.title.slice(0, 150), status: goal.status, reason: goal.blockedReason?.slice(0, 300), mergeSha: goal.mergedSha };
        });
      const analyzed = await this.options.analysis.run({
        workspace, trigger, goals: scopedGoals, budget: policy, headSha, analysisMode, recentOutcomes,
        knownFindings: [...scopedOpportunities].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
        since: trigger === "incremental" ? prior.find(item => item.status === "complete")?.finishedAt : undefined,
        priorCoverage,
      });
      const persisted = new Map<string, RsiOpportunity>();
      for (const candidate of analyzed.opportunities) {
        // Defensive scope guard: cross-Workspace candidates are never persisted or executed.
        if (rsiOwnerId(candidate) !== workspace.scope) continue;
        const result = await this.options.opportunities.create({ ...candidate, workspaceId: workspace.scope, baselineSha: headSha });
        persisted.set(result.opportunity.id, result.opportunity);
      }
      let report = RsiReportSchema.parse({
        ...analyzed, id: analyzed.id || fallbackId, workspaceId: workspace.scope, opportunityIds: [...persisted.keys()], opportunities: [...persisted.values()],
        finishedAt: this.now(), nextScanAt: new Date(Date.parse(this.now()) + workspace.rsiCooldownMinutes * 60_000).toISOString(),
      });
      await this.options.store.write("rsi-reports", report.id, report);
      const eligible = [...persisted.values()].filter(item => !item.goalId && ["discovered", "triaged", "proposed"].includes(item.status))
        .sort((left, right) => right.score - left.score || left.fingerprint.localeCompare(right.fingerprint));
      const completedDependencyIds = await this.completedDependencyIds(workspace.scope);
      let handedOff = false;
      for (const pending of scopedOpportunities.filter(item => item.status === "approved")) {
        try {
          const existingGoal = pending.goalId ? await this.options.store.read<GoalRecord>("goals", pending.goalId) : null;
          const legacyMissingGoal = pending.goalId && !existingGoal && pending.goalId !== rsiGoalId(workspace.scope, pending.id);
          if (legacyMissingGoal) {
            await this.options.opportunities.transition(pending.id, { type: "reopen", reason: "The reserved legacy Goal could not be found." }, "goal-agent", pending);
            continue;
          }
          if (!headSha || handedOff || !pending.approvedBy) continue;
          const live = await this.options.requireActiveProject?.(workspace.scope) ?? workspace;
          const currentHead = await this.options.headSha?.();
          if (!currentHead || live.baseBranch !== workspace.baseBranch) throw new DomainError("HEAD_CHANGED", "The project's base branch changed during analysis.");
          await this.validateExecution(pending, live, currentHead);
          handedOff = true;
          await this.executeOpportunity(pending, pending.approvedBy);
          if (!report.opportunityIds.includes(pending.id)) {
            report = { ...report, opportunityIds: [...report.opportunityIds, pending.id], noActionReason: undefined };
          }
        } catch (error) {
          const reserved = pending.goalId && await this.options.store.read<GoalRecord>("goals", pending.goalId);
          const reason = error instanceof Error ? error.message : String(error);
          if (!reserved && error instanceof DomainError && ["HEAD_CHANGED", "GOAL_CHANGED", "PERMISSION_REQUIRED"].includes(error.code)) {
            await this.options.opportunities.transition(pending.id, { type: "reopen", reason }, "goal-agent", pending).catch(() => {});
          }
          report = { ...report, unresolvedQuestions: [...report.unresolvedQuestions, `${pending.title}: ${reason}`] };
        }
      }
      for (const candidate of eligible) {
        try {
          let current = await this.options.opportunities.get(candidate.id);
          if (!hasAcceptanceBoundary(current)) continue;
          if (current.status === "discovered") current = await this.options.opportunities.transition(current.id, { type: "triage" });
          if (current.status === "triaged") current = await this.options.opportunities.transition(current.id, { type: "propose" });
          if (current.status !== "proposed" || current.goalId || handedOff || !headSha) continue;
          const decision = evaluateAutoExecution({ workspace, opportunity: current, policy, headSha, budgetRemaining: report.status === "complete", trustedCommands: this.options.trustedCommands ?? [], completedDependencyIds });
          if (!decision.allowed) continue;
          const live = await this.options.requireActiveProject?.(workspace.scope) ?? workspace;
          const currentHead = await this.options.headSha?.();
          if (!currentHead || live.baseBranch !== workspace.baseBranch) throw new DomainError("HEAD_CHANGED", "The project's base branch changed during analysis.");
          await this.validateHandoff(current, live, currentHead);
          const liveDecision = evaluateAutoExecution({ workspace: live, opportunity: current, policy: this.options.requireActiveProject ? live.rsiPolicy : policy, headSha: currentHead, budgetRemaining: true, trustedCommands: this.options.trustedCommands ?? [], completedDependencyIds });
          if (!liveDecision.allowed) continue;
          const approved = await this.options.opportunities.transition(current.id, { type: "approve", actor: "goal-agent", reason: decision.reason }, "goal-agent", current);
          handedOff = true;
          await this.executeOpportunity(approved, "goal-agent");
        } catch (error) {
          report = { ...report, unresolvedQuestions: [...report.unresolvedQuestions, `${candidate.title}: ${String(error)}`] };
        }
      }
      return await this.finishReport(report);
    } catch (error) {
      const report = RsiReportSchema.parse({
        schemaVersion: 1, id: fallbackId, workspaceId: workspace.scope, trigger, status: "failed", scope: [workspace.repoPath],
        dimensions: [], opportunityIds: [], opportunities: [], unavailable: [String(error)], exclusions: [], unresolvedQuestions: [],
        nextScanAt: new Date(Date.parse(this.now()) + workspace.rsiCooldownMinutes * 60_000).toISOString(), startedAt, finishedAt: this.now(),
      });
      await this.options.store.write("rsi-reports", report.id, report);
      return report;
    }
  }

  private async finishReport(report: RsiReport): Promise<RsiReport> {
    while (true) {
      const current = await this.options.store.read<RsiReport>("rsi-reports", report.id);
      if (!current || current.workspaceId !== report.workspaceId) throw new DomainError("STATE_CORRUPT", "RSI report changed ownership during the scan.");
      const opportunities = await Promise.all(report.opportunityIds.map(id => this.options.opportunities.get(id)));
      const updated = {
        ...current, opportunities, opportunityIds: report.opportunityIds, noActionReason: report.noActionReason,
        unresolvedQuestions: [...new Set([...current.unresolvedQuestions, ...report.unresolvedQuestions])],
      };
      if (await this.options.store.compareAndSwap<RsiReport>("rsi-reports", report.id, stored => JSON.stringify(stored) === JSON.stringify(current), updated)) return updated;
    }
  }
}

function hasAcceptanceBoundary(opportunity: RsiOpportunity): boolean {
  const ids = opportunity.acceptance.map(item => item.id.trim());
  return opportunity.paths.length > 0 && opportunity.paths.every(path => path.trim())
    && ids.length > 0 && ids.every(Boolean) && new Set(ids).size === ids.length;
}
