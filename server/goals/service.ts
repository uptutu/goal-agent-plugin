import { randomUUID } from "node:crypto";
import { GoalRecordSchema, type GoalRecord, type GoalSpec, type StoredEvent } from "../../shared/model";
import { DomainError } from "../errors";
import { StateStore } from "../state/store";
import { transitionGoal } from "./lifecycle";

export type CreateGoalInput = { projectId: string; rawInput: string; source?: { kind: "manual" | "issue" | "document"; url?: string } };
export type GoalServiceOptions = { store: StateStore; clock?: () => string; id?: () => string };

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

  async get(goalId: string): Promise<GoalRecord> {
    const goal = await this.store.read<GoalRecord>("goals", goalId);
    if (!goal) throw new DomainError("NOT_FOUND", `Goal not found: ${goalId}`);
    return GoalRecordSchema.parse(goal);
  }

  async list(): Promise<GoalRecord[]> {
    return (await this.store.list<GoalRecord>("goals")).map((goal) => GoalRecordSchema.parse(goal));
  }

  async create(input: CreateGoalInput, actor: StoredEvent["actor"] = "paseo-client"): Promise<GoalRecord> {
    if (!input.projectId.trim() || !input.rawInput.trim()) throw new DomainError("INVALID_INPUT", "Project and goal text are required");
    const id = this.id();
    const goal = GoalRecordSchema.parse({
      schemaVersion: 1, id, projectId: input.projectId, source: input.source ?? { kind: "manual" },
      status: "clarifying", rawInput: input.rawInput, specRevision: 0, createdAt: this.clock(),
      clarificationMessages: [{ id: randomUUID(), role: "user", text: input.rawInput, at: this.clock(), specRevision: 0 }],
    });
    await this.store.write("goals", id, goal);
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

  async propose(goalId: string, spec: GoalSpec): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    if (goal.status !== "clarifying") throw new DomainError("INVALID_TRANSITION", "Only clarifying goals can receive proposals");
    const next = transitionGoal(goal, { type: "set", status: "awaiting-confirmation" });
    next.pendingSpec = spec;
    await this.store.write("goals", goalId, next);
    await this.audit("goal.propose", goalId, "ok", { assumption: "Proposal awaits explicit user confirmation" }, "goal-agent");
    return next;
  }

  async confirm(goalId: string, spec: GoalSpec, actor: StoredEvent["actor"] = "paseo-client", reason?: string): Promise<GoalRecord> {
    const goal = await this.get(goalId);
    const next = transitionGoal(goal, { type: "confirm", spec });
    delete next.pendingSpec;
    await this.store.write("goals", goalId, next);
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
    const next = { ...goal, status: "clarifying" as const, pendingSpec: undefined };
    await this.store.write("goals", goalId, next);
    await this.audit("goal.requestChanges", goalId);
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
