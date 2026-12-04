import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { RsiOpportunitySchema, rsiFindingKey, rsiOwnerId, type RsiOpportunity, type RsiOpportunityStatus } from "../../shared/rsi-model";
import { DomainError } from "../errors";
import { StateStore } from "../state/store";

export type NewOpportunity = Omit<RsiOpportunity, "id" | "fingerprint" | "score" | "scoreBreakdown" | "status" | "createdAt" | "updatedAt" | "revalidationRequired" | "decisionReason" | "approvedBy" | "duplicateOf" | "acceptance" | "workspaceId"> & {
  workspaceId: string;
  sourceGoalId?: string;
  acceptance?: RsiOpportunity["acceptance"];
};
export type OpportunityEvent =
  | { type: "triage" } | { type: "propose" } | { type: "approve"; actor: "paseo-client" | "goal-agent"; reason: string }
  | { type: "reject"; reason: string } | { type: "defer"; reason: string } | { type: "start"; goalId?: string } | { type: "verify" }
  | { type: "merge"; goalId: string } | { type: "duplicate"; canonicalId: string } | { type: "invalidate"; reason: string }
  | { type: "link"; goalId: string } | { type: "reopen"; reason: string };
export type OpportunityScore = { total: number; breakdown: Record<string, number> };

const allowed: Record<RsiOpportunityStatus, RsiOpportunityStatus[]> = {
  discovered: ["triaged", "duplicate", "invalid", "rejected"], triaged: ["proposed", "approved", "deferred", "rejected", "duplicate", "invalid"],
  proposed: ["approved", "deferred", "rejected", "duplicate", "invalid"], approved: ["executing", "deferred", "rejected"],
  executing: ["verifying", "rejected", "invalid"], verifying: ["merged", "executing", "rejected", "invalid"], merged: [],
  deferred: ["triaged", "proposed", "rejected"], rejected: ["triaged"], duplicate: [], invalid: ["triaged"],
};

const candidateStatuses: RsiOpportunityStatus[] = ["discovered", "triaged", "proposed"];
const createQueues = new WeakMap<StateStore, Promise<unknown>>();
const handoffQueues = new Map<string, Promise<unknown>>();

function isUnlinkedCandidate(opportunity: RsiOpportunity): boolean {
  return !opportunity.goalId && candidateStatuses.includes(opportunity.status);
}

function pathSet(paths: string[]): string[] {
  return [...new Set(paths)].sort();
}

function sameEvidenceAnchor(left: string, right: string): boolean {
  if (left === right) return true;
  const location = (ref: string) => {
    const match = ref.match(/^(.*):(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/);
    return match ? { path: match[1]!, start: Number(match[2]), end: Number(match[3] ?? match[2]) } : undefined;
  };
  const leftLocation = location(left);
  const rightLocation = location(right);
  if (!leftLocation || !rightLocation || leftLocation.path !== rightLocation.path) return false;
  return leftLocation.start <= rightLocation.end + 5 && rightLocation.start <= leftLocation.end + 5;
}

function sameSnapshot(left: RsiOpportunity, right: RsiOpportunity): boolean {
  return JSON.stringify(RsiOpportunitySchema.parse(left)) === JSON.stringify(RsiOpportunitySchema.parse(right));
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter((item) => item.length > 2));
}
function similarity(a: string, b: string): number {
  const left = tokens(a); const right = tokens(b);
  const union = new Set([...left, ...right]);
  if (!union.size) return 0;
  return [...left].filter((item) => right.has(item)).length / union.size;
}

export class OpportunityService {
  private now: () => string;
  private id: () => string;
  constructor(private options: { store: StateStore; now?: () => string; id?: () => string }) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.id = options.id ?? (() => `opportunity_${randomUUID()}`);
  }

  score(opportunity: RsiOpportunity): OpportunityScore {
    const riskPenalty = opportunity.risk === "low" ? 1 : opportunity.risk === "medium" ? 0.6 : 0.2;
    const breakdown = {
      goalAlignment: opportunity.goalAlignment * 0.25, value: opportunity.value * 0.2,
      confidence: opportunity.confidence * 0.2, urgency: opportunity.urgency * 0.15,
      effort: (1 - opportunity.effort) * 0.1, risk: riskPenalty * 0.1,
    };
    return { total: Number(Object.values(breakdown).reduce((sum, value) => sum + value, 0).toFixed(4)), breakdown };
  }

  create(input: NewOpportunity): Promise<{ opportunity: RsiOpportunity; duplicateOf?: string }> {
    const { store } = this.options;
    const result = (createQueues.get(store) ?? Promise.resolve()).then(() => this.createOrObserve(input));
    createQueues.set(store, result.catch(() => undefined));
    return result;
  }

  private async createOrObserve(input: NewOpportunity): Promise<{ opportunity: RsiOpportunity; duplicateOf?: string }> {
    const existing = await this.options.store.list<RsiOpportunity>("opportunities");
    const title = input.title.toLowerCase().trim();
    const paths = pathSet(input.paths);
    const fingerprint = createHash("sha256").update(JSON.stringify([input.workspaceId, input.dimension, input.type, title, paths])).digest("hex");
    const owned = existing.filter((item) => rsiOwnerId(item) === input.workspaceId);
    const matches = owned.filter((item) =>
      item.dimension === input.dimension && item.type === input.type && isDeepStrictEqual(pathSet(item.paths ?? []), paths));
    const textMatches = input.findingKey?.startsWith("legacy:") ? [] : matches.filter(item => !input.findingKey || !item.findingKey);
    const duplicate = owned.find((item) => input.findingKey === rsiFindingKey(item)
      && item.evidence.some(previous => input.evidence.some(current => {
        return current.kind === previous.kind && sameEvidenceAnchor(current.ref, previous.ref);
      }))
    )
      ?? textMatches.find((item) => item.fingerprint === fingerprint || item.title.toLowerCase().trim() === title)
      ?? textMatches.find((item) => similarity(`${item.title} ${item.summary}`, `${input.title} ${input.summary}`) >= 0.8);
    if (duplicate) {
      const opportunity = await this.refreshDuplicate(RsiOpportunitySchema.parse(duplicate), input);
      await this.audit("rsi.opportunity.duplicate-observation", opportunity, "goal-agent");
      return { opportunity, duplicateOf: duplicate.id };
    }
    const now = this.now();
    const findingKey = input.findingKey?.startsWith("legacy:") ? undefined : input.findingKey;
    const base = RsiOpportunitySchema.parse({ ...input, id: this.id(), fingerprint, findingKey, status: "discovered", createdAt: now, updatedAt: now });
    const score = this.score(base);
    const opportunity = { ...base, score: score.total, scoreBreakdown: score.breakdown };
    const created = await this.options.store.compareAndSwap<RsiOpportunity>("opportunities", opportunity.id, (stored) => stored === null, opportunity);
    if (!created) throw new DomainError("INVALID_TRANSITION", `Opportunity already exists: ${opportunity.id}`);
    await this.audit("rsi.opportunity.create", opportunity, opportunity.createdBy);
    return { opportunity };
  }

  private async refreshDuplicate(current: RsiOpportunity, input: NewOpportunity): Promise<RsiOpportunity> {
    while (!current.goalId && (current.status === "deferred" || isUnlinkedCandidate(current)) && input.baselineSha?.trim()
      && (current.baselineSha !== input.baselineSha || (input.goalRevision !== undefined && current.goalRevision !== input.goalRevision))
      && Date.parse(input.evidenceAt) > Date.parse(current.evidenceAt)) {
      const refreshed = RsiOpportunitySchema.parse({
        ...current,
        evidence: input.evidence, evidenceAt: input.evidenceAt, suggestedAcceptance: input.suggestedAcceptance, acceptance: input.acceptance,
        risk: input.risk, confidence: input.confidence, value: input.value, urgency: input.urgency, effort: input.effort, goalAlignment: input.goalAlignment,
        dependencies: input.dependencies, baselineSha: input.baselineSha, sourceGoalId: input.sourceGoalId, goalRevision: input.goalRevision,
        revalidationRequired: false,
        updatedAt: this.now(),
      });
      const score = this.score(refreshed);
      const next = { ...refreshed, score: score.total, scoreBreakdown: score.breakdown };
      if (await this.compareAndSwap(current, next)) return next;
      current = await this.get(current.id);
    }
    return current;
  }

  async transition(
    id: string, event: OpportunityEvent,
    actor: "paseo-client" | "goal-agent" = event.type === "approve" ? event.actor : "goal-agent",
    expected?: RsiOpportunity,
  ): Promise<RsiOpportunity> {
    if (event.type === "reopen" || event.type === "reject" || event.type === "defer") {
      return this.withHandoff(id, () => this.applyTransition(id, event, actor, expected));
    }
    return this.applyTransition(id, event, actor, expected);
  }

  async withHandoff<T>(id: string, work: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([this.options.store.root, id]);
    const running = (handoffQueues.get(key) ?? Promise.resolve()).then(work);
    const settled = running.catch(() => undefined);
    handoffQueues.set(key, settled);
    try {
      return await running;
    } finally {
      if (handoffQueues.get(key) === settled) handoffQueues.delete(key);
    }
  }

  private async applyTransition(
    id: string, event: OpportunityEvent, actor: "paseo-client" | "goal-agent", expected?: RsiOpportunity,
  ): Promise<RsiOpportunity> {
    const current = await this.get(id);
    if (expected && !sameSnapshot(current, expected)) {
      throw new DomainError("INVALID_TRANSITION", `Opportunity changed before ${event.type}: ${id}`);
    }
    const reason = "reason" in event ? event.reason : undefined;
    if ("reason" in event && !reason?.trim()) {
      throw new DomainError("INVALID_INPUT", "A decision reason is required");
    }
    const goalId = "goalId" in event ? event.goalId : undefined;
    if (goalId && current.goalId && goalId !== current.goalId) {
      throw new DomainError("INVALID_TRANSITION", `Opportunity already belongs to Goal ${current.goalId}`);
    }
    const decisionOnHandoff = event.type === "reopen" || event.type === "reject" || event.type === "defer";
    const release = decisionOnHandoff && current.status === "approved";
    if (decisionOnHandoff && current.goalId && await this.options.store.read("goals", current.goalId)) {
      throw new DomainError("INVALID_TRANSITION", `Goal handoff has started. Manage the decision on Goal ${current.goalId}.`);
    }
    const nextStatus: RsiOpportunityStatus = event.type === "link" ? current.status : event.type === "triage" ? "triaged"
      : event.type === "propose" || event.type === "reopen" ? "proposed" : event.type === "approve" ? "approved"
      : event.type === "reject" ? "rejected" : event.type === "defer" ? "deferred"
      : event.type === "start" ? "executing" : event.type === "verify" ? "verifying"
      : event.type === "merge" ? "merged" : event.type === "duplicate" ? "duplicate" : "invalid";
    if (event.type === "link") {
      if (current.goalId === goalId) return current;
      if (current.status !== "approved" && current.status !== "executing") {
        throw new DomainError("INVALID_TRANSITION", `Cannot link a ${current.status} opportunity`);
      }
    } else if (current.status === nextStatus && !(event.type === "approve" && event.actor === "paseo-client" && current.approvedBy !== "paseo-client")) {
      return current;
    } else {
      if (event.type === "merge" && current.status !== "verifying") throw new DomainError("INVALID_TRANSITION", "Only verifying opportunities can merge");
      const linkedFailure = event.type === "invalidate" && current.status === "approved" && Boolean(current.goalId);
      const manualDeferredApproval = event.type === "approve" && event.actor === "paseo-client" && actor === "paseo-client" && current.status === "deferred";
      const manualTakeover = event.type === "approve" && event.actor === "paseo-client" && actor === "paseo-client" && current.status === "approved";
      const scanReopen = (event.type === "triage" || event.type === "propose")
        && (current.goalId || (actor === "goal-agent" && !isUnlinkedCandidate(current)));
      const unqualifiedApproval = event.type === "approve" && event.actor === "goal-agent"
        && (current.goalId || current.revalidationRequired);
      const reopenReservation = event.type === "reopen" && current.status === "approved";
      if (scanReopen || unqualifiedApproval || (!linkedFailure && !manualDeferredApproval && !manualTakeover && !reopenReservation && !allowed[current.status].includes(nextStatus))) {
        throw new DomainError("INVALID_TRANSITION", `Cannot transition opportunity ${current.status} → ${nextStatus}`);
      }
    }
    const next = RsiOpportunitySchema.parse({
      ...current, status: nextStatus, updatedAt: this.now(),
      decisionReason: reason ?? current.decisionReason,
      approvedBy: event.type === "approve" ? event.actor : release ? undefined : current.approvedBy,
      duplicateOf: event.type === "duplicate" ? event.canonicalId : current.duplicateOf,
      goalId: release ? undefined : goalId ?? current.goalId,
    });
    if (!await this.compareAndSwap(current, next)) {
      if (!expected) {
        const latest = await this.get(id);
        if ((event.type === "link" && latest.goalId === event.goalId) || sameSnapshot(latest, { ...next, updatedAt: latest.updatedAt })) {
          return latest;
        }
      }
      throw new DomainError("INVALID_TRANSITION", `Opportunity changed before ${event.type}: ${id}`);
    }
    await this.audit(`rsi.opportunity.${event.type}`, next, actor, reason);
    return next;
  }

  async revalidate(opportunity: RsiOpportunity, context: { headSha: string; goalRevision?: number }): Promise<RsiOpportunity> {
    const current = await this.get(opportunity.id);
    if (!sameSnapshot(current, opportunity) || !isUnlinkedCandidate(current) || current.revalidationRequired) return current;
    const stale = !current.baselineSha?.trim() || current.baselineSha !== context.headSha
      || (current.goalRevision !== undefined && context.goalRevision !== undefined && current.goalRevision !== context.goalRevision);
    if (!stale) return current;
    const next: RsiOpportunity = {
      ...current, status: current.status === "discovered" ? "triaged" : current.status,
      revalidationRequired: true, updatedAt: this.now(),
    };
    if (!await this.compareAndSwap(current, next)) return this.get(current.id);
    await this.audit("rsi.opportunity.revalidate", next, "goal-agent");
    return next;
  }

  private compareAndSwap(current: RsiOpportunity, next: RsiOpportunity): Promise<boolean> {
    return this.options.store.compareAndSwap<RsiOpportunity>(
      "opportunities", current.id,
      (stored) => stored !== null && sameSnapshot(stored, current),
      next,
    );
  }

  async get(id: string): Promise<RsiOpportunity> {
    const opportunity = await this.options.store.read<RsiOpportunity>("opportunities", id);
    if (!opportunity) throw new DomainError("NOT_FOUND", `Opportunity not found: ${id}`);
    return RsiOpportunitySchema.parse(opportunity);
  }

  private async audit(action: string, opportunity: RsiOpportunity, actor: "paseo-client" | "goal-agent", reason?: string) {
    const owner = rsiOwnerId(opportunity);
    await this.options.store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: this.now(), actor, action, result: opportunity.status, details: { ...(owner ? { workspaceId: owner } : {}), opportunityId: opportunity.id, ...(reason ? { reason } : {}) } });
  }
}
