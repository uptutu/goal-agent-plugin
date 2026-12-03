import { createHash, randomUUID } from "node:crypto";
import { GoalRecordSchema, type ClarificationAnswer, type GoalRecord, type GoalSource, type GoalSpec, type GoalUnderstanding, type StoredEvent } from "../../shared/model";
import { truncateGoalTitle } from "../../shared/goal-title";
import { DomainError } from "../errors";
import { StateStore } from "../state/store";
import { transitionGoal } from "./lifecycle";
import { assertWorkflowBootstrapSpec } from "../projects/workflow";

export type CreateGoalInput = {
  workspaceId: string; rawInput: string; source?: GoalSource; provider?: string;
  rsi?: { opportunityId: string; sourceGoalId?: string; risk: GoalRecord["riskLevel"] };
  workflowBootstrap?: boolean;
};
export type GoalServiceOptions = { store: StateStore; clock?: () => string; id?: () => string };

export function rsiGoalId(workspaceId: string, opportunityId: string): string {
  return `goal_rsi_${createHash("sha256").update(JSON.stringify([workspaceId, opportunityId])).digest("hex")}`;
}

export class GoalService {
  private store: StateStore;
  private clock: () => string;
  private id: () => string;

  constructor({ store, clock = () => new Date().toISOString(), id = () => `goal_${randomUUID()}` }: GoalServiceOptions) {
    this.store = store;
    this.clock = clock;
    this.id = id;
  }

  private async audit(action: string, goalId: string, result = "ok", details: Record<string, unknown> = {}, actor: StoredEvent["actor"] = "paseo-client") {
    await this.store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: this.clock(), actor, action, goalId, result, details });
  }

  async get(goalId: string, expectedWorkspaceId?: string): Promise<GoalRecord> {
    const goal = await this.store.read<GoalRecord>("goals", goalId);
    if (!goal) throw new DomainError("NOT_FOUND", `Goal not found: ${goalId}`);
    const parsed = GoalRecordSchema.parse(goal);
    // Cross-Workspace reads fail as NOT_FOUND so existence never leaks across Workspaces.
    if (expectedWorkspaceId !== undefined && parsed.workspaceId !== expectedWorkspaceId) throw new DomainError("NOT_FOUND", `Goal not found: ${goalId}`);
    return parsed;
  }

  /**
   * Goals in one Workspace, or — with no argument — every stored Goal including unmapped
   * pre-migration records. The unscoped form is for callers that scope downstream themselves (the
   * RSI scan filters on `goalOwnerId`) and for the migration; it is not a user-facing read, because
   * every user-facing surface goes through the Workspace-scoped snapshot.
   */
  async list(workspaceId?: string): Promise<GoalRecord[]> {
    const goals = (await this.store.list<GoalRecord>("goals")).map((goal) => GoalRecordSchema.parse(goal));
    return workspaceId === undefined ? goals : goals.filter((goal) => goal.workspaceId === workspaceId);
  }

  async create(input: CreateGoalInput, actor: StoredEvent["actor"] = "paseo-client"): Promise<GoalRecord> {
    if (!input.workspaceId.trim() || !input.rawInput.trim()) throw new DomainError("INVALID_INPUT", "Workspace and goal text are required");
    const { rsi } = input;
    const id = rsi ? rsiGoalId(input.workspaceId, rsi.opportunityId) : this.id();
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2, id, workspaceId: input.workspaceId, source: input.source ?? { kind: "manual" },
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.workflowBootstrap ? { workflowBootstrap: true, kind: "maintenance" } : {}),
      ...(rsi ? { kind: "rsi", parentGoalId: rsi.sourceGoalId, riskLevel: rsi.risk } : {}),
      status: "clarifying", rawInput: input.rawInput, specRevision: 0, createdAt: this.clock(),
      clarificationMessages: [{ id: randomUUID(), role: "user", text: input.rawInput, at: this.clock(), specRevision: 0 }],
    });
    if (rsi) {
      const created = await this.store.compareAndSwap<GoalRecord>("goals", id, current => current === null, goal);
      if (!created) return this.get(id, input.workspaceId);
    } else {
      await this.store.write("goals", id, goal);
    }
    await this.audit("goal.create", id, "ok", {}, actor);
    return goal;
  }

  async answerClarification(goalId: string, answer: string): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "clarifying" || !answer.trim()) throw new DomainError("INVALID_TRANSITION", "Goal is not accepting clarification answers");
    const next = {
      ...goal,
      lastClarificationAnswer: answer.trim(),
      clarificationAnswers: [...(goal.clarificationAnswers ?? []), answer.trim()],
      clarificationMessages: [...(goal.clarificationMessages ?? []), { id: randomUUID(), role: "user" as const, text: answer.trim(), at: this.clock(), specRevision: goal.specRevision }],
    };
    await this.store.write("goals", goalId, next);
    await this.audit("goal.answerClarification", goalId);
    return next;
  }

  async propose(goalId: string, spec: GoalSpec, workflowBootstrap = false): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "clarifying") throw new DomainError("INVALID_TRANSITION", "Only clarifying goals can receive proposals");
    assertWorkflowBootstrapSpec(workflowBootstrap ? { ...goal, workflowBootstrap: true } : goal, spec);
    const next = transitionGoal(goal, { type: "set", status: "awaiting-confirmation" });
    if (workflowBootstrap) next.workflowBootstrap = true;
    next.pendingSpec = spec;
    // A specification supplied here is the title's source of truth; a summary from an earlier
    // clarification must not keep describing a Goal the user has since changed.
    delete next.summary;
    if (goal.questionnaire) {
      next.goalUnderstanding = { restatement: goal.restatement ?? spec.title, spec, assumptions: goal.assumptions };
      next.clarificationPhase = "ready";
    }
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goalId, current => current?.status === goal.status && (current.revision ?? 0) === goal.revision, next);
    if (!saved) throw new DomainError("GOAL_CHANGED", "Goal changed before the proposal was saved");
    await this.audit("goal.propose", goalId, "ok", { assumption: "Proposal awaits explicit user confirmation" }, "goal-agent");
    return next;
  }

  async confirm(goalId: string, spec: GoalSpec, actor: StoredEvent["actor"] = "paseo-client", reason?: string, understanding?: Pick<GoalUnderstanding, "restatement" | "assumptions">, rsi?: NonNullable<CreateGoalInput["rsi"]>): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    assertWorkflowBootstrapSpec(goal, spec);
    const next = transitionGoal(goal, { type: "confirm", spec });
    if (rsi) {
      next.kind = "rsi";
      next.parentGoalId = rsi.sourceGoalId;
      next.riskLevel = rsi.risk;
    }
    delete next.pendingSpec;
    if (understanding) {
      next.restatement = understanding.restatement.trim();
      next.assumptions = understanding.assumptions.map((item) => item.trim()).filter(Boolean);
    }
    // The semantic summary survives the confirmation only while it still describes the Goal. Once
    // the user edits the title, the summary follows the edited title instead of masking it.
    const proposedTitle = goal.pendingSpec?.title ?? goal.goalUnderstanding?.spec.title;
    next.summary = proposedTitle !== undefined && proposedTitle !== spec.title
      ? truncateGoalTitle(spec.title)
      : goal.summary;
    next.goalUnderstanding = { restatement: next.restatement ?? spec.title, spec, assumptions: next.assumptions };
    next.clarificationPhase = "ready";
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goalId, current => current?.status === goal.status && (current.revision ?? 0) === goal.revision, next);
    if (!saved) throw new DomainError("GOAL_CHANGED", "Goal changed before the specification was confirmed");
    await this.audit("goal.confirm", goalId, "ok", { specHash: next.specHash, specRevision: next.specRevision, ...(reason ? { reason } : {}) }, actor);
    return next;
  }

  async pause(goalId: string): Promise<GoalRecord> {
    const next = transitionGoal(await this.get(goalId), { type: "pause" });
    await this.store.write("goals", goalId, next);
    await this.audit("goal.pause", goalId);
    return next;
  }

  async resume(goalId: string): Promise<GoalRecord> {
    const next = transitionGoal(await this.get(goalId), { type: "resume" });
    await this.store.write("goals", goalId, next);
    await this.audit("goal.resume", goalId);
    return next;
  }

  async cancel(goalId: string): Promise<GoalRecord> {
    const next = transitionGoal(await this.get(goalId), { type: "cancel" });
    await this.store.write("goals", goalId, next);
    await this.audit("goal.cancel", goalId);
    return next;
  }

  async reject(goalId: string): Promise<GoalRecord> {
    const next = transitionGoal(await this.get(goalId), { type: "reject" });
    await this.store.write("goals", goalId, next);
    await this.audit("goal.reject", goalId);
    return next;
  }

  async requestChanges(goalId: string): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "awaiting-confirmation") throw new DomainError("INVALID_TRANSITION", "Only awaiting-confirmation goals can request changes");
    // The understanding was rejected, so its summary goes with it: the next clarification writes
    // a new one.
    const next = { ...goal, status: "clarifying" as const, pendingSpec: undefined, goalUnderstanding: undefined, summary: undefined, clarificationPhase: "answering" as const };
    await this.store.write("goals", goalId, next);
    await this.audit("goal.requestChanges", goalId);
    return next;
  }

  async saveQuestionnaireAnswers(goalId: string, answers: ClarificationAnswer[]): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "clarifying" || !goal.questionnaire) throw new DomainError("INVALID_TRANSITION", "Goal is not accepting questionnaire answers");
    const next = { ...goal, questionnaireAnswers: answers, clarificationPhase: "answering" as const };
    await this.store.write("goals", goalId, next);
    await this.audit("goal.saveQuestionnaireAnswers", goalId, "ok", { questionCount: answers.length });
    return next;
  }

  async saveQuestionnaireDraft(goalId: string, answers: ClarificationAnswer[]): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "clarifying" || !goal.questionnaire || ["generating", "understanding"].includes(goal.clarificationPhase)) throw new DomainError("INVALID_TRANSITION", "Goal is not accepting questionnaire answers");
    const known = new Map(goal.questionnaire.questions.map((question) => [question.id, question]));
    const seen = new Set<string>();
    for (const answer of answers) {
      const question = known.get(answer.questionId);
      if (!question || seen.has(answer.questionId)) throw new DomainError("INVALID_ANSWERS", `Unknown or duplicate question: ${answer.questionId}`);
      seen.add(answer.questionId);
      if (answer.skipped && question.required) throw new DomainError("INVALID_ANSWERS", `Required question cannot be skipped: ${answer.questionId}`);
      const options = new Set(question.options.map((option) => option.id));
      if (answer.selectedOptionIds.some((id) => !options.has(id))) throw new DomainError("INVALID_ANSWERS", `Unknown option for question ${answer.questionId}`);
      if (answer.selectedOptionIds.length > 1 && question.kind === "single") throw new DomainError("INVALID_ANSWERS", `Single-choice question has multiple selections: ${answer.questionId}`);
    }
    const next = { ...goal, questionnaireAnswers: goal.questionnaire.questions.map((question) => answers.find((answer) => answer.questionId === question.id) ?? { questionId: question.id, selectedOptionIds: [], customResponse: "", skipped: !question.required }) };
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goalId, current =>
      current?.status === goal.status && (current.revision ?? 0) === goal.revision &&
      current.clarificationRequestId === goal.clarificationRequestId && (current.clarificationPhase ?? "idle") === goal.clarificationPhase, next);
    if (!saved) throw new DomainError("GOAL_CHANGED", "Goal changed while saving the questionnaire draft");
    return next;
  }

  async approveRisk(goalId: string, decision: "approve" | "reject", reason: string): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "blocked" || !reason.trim()) throw new DomainError("INVALID_TRANSITION", "Risk approval requires a blocked goal and reason");
    const next = { ...goal, blockedReason: undefined, humanStopped: decision === "reject", riskApproval: { decision, reason, at: this.clock() } };
    if (decision === "approve") next.status = goal.resumeStatus ?? "approved";
    if (next.status === "running") await this.store.write("locks", goalId, { executionId: "resume", goalId, step: "run", leaseExpiresAt: new Date(0).toISOString(), status: "unknown" });
    await this.store.write("goals", goalId, next);
    await this.audit("goal.approveRisk", goalId, decision, { reason });
    return next;
  }
}
