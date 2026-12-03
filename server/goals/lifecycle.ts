import { createHash } from "node:crypto";
import { GoalRecordSchema, GoalSpecSchema, type GoalRecord, type GoalSpec } from "../../shared/model";
import { DomainError } from "../errors";

export type GoalEvent =
  | { type: "confirm"; spec: GoalSpec } | { type: "start" } | { type: "block"; reason: string }
  | { type: "pause" } | { type: "resume" } | { type: "fail"; reason: string }
  | { type: "merge"; sha: string } | { type: "reject" } | { type: "cancel" }
  | { type: "set"; status: GoalRecord["status"] };

const allowed: Record<GoalRecord["status"], GoalRecord["status"][]> = {
  draft: ["clarifying", "rejected", "canceled"], clarifying: ["awaiting-confirmation", "rejected", "canceled"],
  "awaiting-confirmation": ["approved", "rejected"], approved: ["planning", "ready", "running", "paused", "blocked", "failed", "canceled"],
  planning: ["ready", "running", "paused", "blocked", "failed", "canceled"], ready: ["running", "planning", "paused", "blocked", "failed", "canceled"],
  running: ["verifying", "paused", "blocked", "failed", "canceled"], verifying: ["reviewing", "pr-open", "running", "paused", "blocked", "failed", "canceled"],
  reviewing: ["pr-open", "verifying", "running", "paused", "blocked", "failed", "canceled"], "pr-open": ["merging", "reviewing", "paused", "blocked", "failed", "canceled"],
  merging: ["merged", "blocked", "failed"], merged: ["rsi-cooldown"], "rsi-cooldown": ["approved", "planning", "paused", "blocked", "failed"],
  rejected: [], canceled: [], paused: [], blocked: [], failed: [],
};

export function transitionGoal(goal: GoalRecord, event: GoalEvent): GoalRecord {
  const next = { ...goal };
  if (event.type === "pause") {
    if (!["draft", "clarifying", "awaiting-confirmation", "approved", "planning", "ready", "running", "verifying", "reviewing", "pr-open"].includes(goal.status)) {
      throw new DomainError("INVALID_TRANSITION", `Cannot pause ${goal.status}`);
    }
    next.status = "paused";
    next.pausedAt = new Date().toISOString();
    next.resumeStatus = goal.status;
    return next;
  }
  if (event.type === "resume") {
    if (goal.status !== "paused") throw new DomainError("INVALID_TRANSITION", "Only paused goals can resume");
    next.status = goal.resumeStatus ?? "approved";
    delete next.pausedAt;
    delete next.resumeStatus;
    return next;
  }
  if (event.type === "block" || event.type === "fail") {
    if (["merged", "paused", "canceled", "rejected", "failed"].includes(goal.status)) throw new DomainError("INVALID_TRANSITION", `Cannot ${event.type} ${goal.status}`);
    if (!event.reason.trim()) throw new DomainError("INVALID_INPUT", "A stop reason is required");
    next.status = event.type === "block" ? "blocked" : "failed";
    next.resumeStatus = goal.status;
    next.blockedReason = event.reason;
    return next;
  }
  if (event.type === "reject" || event.type === "cancel") {
    if (goal.status === "canceled" || goal.status === "rejected") return goal;
    if (goal.status === "merged") throw new DomainError("INVALID_TRANSITION", "Merged goals cannot be changed");
    next.status = event.type === "reject" ? "rejected" : "canceled";
    const stoppedWithoutRecoverableStage = ["blocked", "failed", "paused"].includes(goal.status);
    const resumeStatus = stoppedWithoutRecoverableStage ? goal.resumeStatus : goal.status;
    if (resumeStatus) next.resumeStatus = resumeStatus;
    else delete next.resumeStatus;
    return next;
  }
  if (event.type === "merge") {
    if (goal.status !== "merging") throw new DomainError("INVALID_TRANSITION", "Only merging goals can merge");
    if (!/^[a-f0-9]{40}$/i.test(event.sha)) throw new DomainError("INVALID_INPUT", "A full merge SHA is required");
    next.status = "merged";
    next.mergedSha = event.sha;
    next.mergedAt = new Date().toISOString();
    return next;
  }
  if (event.type === "confirm") {
    if (goal.status !== "awaiting-confirmation") throw new DomainError("INVALID_TRANSITION", "Only awaiting-confirmation goals can confirm");
    const parsed = GoalSpecSchema.safeParse(event.spec);
    if (!parsed.success) throw new DomainError("INVALID_SPEC", `Invalid spec: ${parsed.error.message}`);
    const criteria = parsed.data.acceptanceCriteria;
    if (new Set(criteria.map(criterion => criterion.id)).size !== criteria.length) throw new DomainError("INVALID_SPEC", "Acceptance criterion IDs must be unique");
    if (goal.specHash && goal.specHash === hashSpec(parsed.data)) throw new DomainError("INVALID_SPEC", "Specification has not changed");
    next.spec = parsed.data;
    next.specRevision = goal.specRevision + 1;
    next.specHash = hashSpec(parsed.data);
    next.confirmedAt = new Date().toISOString();
    next.status = "approved";
    next.acceptance = parsed.data.acceptanceCriteria;
    next.boundaries = { allowPaths: parsed.data.allowedPaths, forbidPaths: parsed.data.forbiddenPaths };
    return next;
  }
  if (event.type === "start") {
    if (!["approved", "ready"].includes(goal.status)) throw new DomainError("INVALID_TRANSITION", `Cannot start ${goal.status}; confirmation required`);
    next.status = "running";
    return next;
  }
  if (event.type === "set") {
    if (!allowed[goal.status].includes(event.status) && goal.status !== event.status) {
      throw new DomainError("INVALID_TRANSITION", `Cannot transition ${goal.status} → ${event.status}`);
    }
    next.status = event.status;
    return next;
  }
  return next;
}

export function hashSpec(spec: GoalSpec): string {
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex");
}
