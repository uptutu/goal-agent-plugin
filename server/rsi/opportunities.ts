import { createHash, randomUUID } from "node:crypto";
import { RsiOpportunitySchema, rsiOwnerId, type RsiOpportunity, type RsiOpportunityStatus } from "../../shared/rsi-model";
import { DomainError } from "../errors";
import { StateStore } from "../state/store";

export type NewOpportunity = Omit<RsiOpportunity, "id" | "fingerprint" | "score" | "scoreBreakdown" | "status" | "createdAt" | "updatedAt" | "revalidationRequired" | "decisionReason" | "duplicateOf" | "acceptance" | "workspaceId"> & { workspaceId: string };
export type OpportunityEvent =
  | { type: "triage" } | { type: "propose" } | { type: "approve"; actor: "paseo-client" | "goal-agent"; reason: string }
  | { type: "reject"; reason: string } | { type: "defer"; reason: string } | { type: "start"; goalId?: string } | { type: "verify" }
  | { type: "merge"; goalId: string } | { type: "duplicate"; canonicalId: string } | { type: "invalidate"; reason: string }
  | { type: "link"; goalId: string };
export type OpportunityScore = { total: number; breakdown: Record<string, number> };

const allowed: Record<RsiOpportunityStatus, RsiOpportunityStatus[]> = {
  discovered: ["triaged", "duplicate", "invalid", "rejected"], triaged: ["proposed", "approved", "deferred", "rejected", "duplicate", "invalid"],
  proposed: ["approved", "deferred", "rejected", "duplicate", "invalid"], approved: ["executing", "deferred", "rejected"],
  executing: ["verifying", "rejected", "invalid"], verifying: ["merged", "executing", "rejected", "invalid"], merged: [],
  deferred: ["triaged", "proposed", "rejected"], rejected: ["triaged"], duplicate: [], invalid: ["triaged"],
};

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

  async create(input: NewOpportunity): Promise<{ opportunity: RsiOpportunity; duplicateOf?: string }> {
    const existing = await this.options.store.list<RsiOpportunity>("opportunities");
    // Fingerprints and duplicate detection are scoped to the explicit Workspace owner. Unmapped
    // legacy records stay ownerless and cannot suppress a Workspace's new opportunities.
    const fingerprint = createHash("sha256").update(JSON.stringify([input.workspaceId, input.dimension, input.title.toLowerCase().trim(), [...input.paths].sort()])).digest("hex");
    const duplicate = existing.find((item) => rsiOwnerId(item) === input.workspaceId && item.fingerprint === fingerprint)
      ?? existing.find((item) => rsiOwnerId(item) === input.workspaceId && !["merged", "rejected", "invalid"].includes(item.status) && similarity(`${item.title} ${item.summary}`, `${input.title} ${input.summary}`) >= 0.8);
    if (duplicate) {
      const merged = RsiOpportunitySchema.parse({
        ...duplicate,
        evidence: [...duplicate.evidence, ...input.evidence.filter((item) => !duplicate.evidence.some((existing) => existing.ref === item.ref && existing.summary === item.summary))],
        updatedAt: this.now(),
      });
      await this.options.store.write("opportunities", duplicate.id, merged);
      await this.audit("rsi.opportunity.duplicate-observation", merged, "goal-agent");
      return { opportunity: merged, duplicateOf: duplicate.id };
    }
    const now = this.now();
    const base = RsiOpportunitySchema.parse({ ...input, id: this.id(), fingerprint, status: "discovered", createdAt: now, updatedAt: now });
    const score = this.score(base);
    const opportunity = { ...base, score: score.total, scoreBreakdown: score.breakdown };
    await this.options.store.write("opportunities", opportunity.id, opportunity);
    await this.audit("rsi.opportunity.create", opportunity, opportunity.createdBy);
    return { opportunity };
  }

  async transition(id: string, event: OpportunityEvent, actor: "paseo-client" | "goal-agent" = "goal-agent"): Promise<RsiOpportunity> {
    const current = await this.get(id);
    // Linking records which Goal an opportunity became without changing its stage. It is
    // idempotent: a repeated link is not an event, so a restart cannot spam the audit log.
    if (event.type === "link") {
      if (current.goalId === event.goalId) return current;
      if (current.goalId) throw new DomainError("INVALID_TRANSITION", `Opportunity already belongs to Goal ${current.goalId}`);
      const linked = RsiOpportunitySchema.parse({ ...current, goalId: event.goalId, updatedAt: this.now() });
      await this.options.store.write("opportunities", id, linked);
      await this.audit("rsi.opportunity.link", linked, actor);
      return linked;
    }
    const nextStatus: RsiOpportunityStatus | undefined = event.type === "triage" ? "triaged"
      : event.type === "propose" ? "proposed" : event.type === "approve" ? "approved"
      : event.type === "reject" ? "rejected" : event.type === "defer" ? "deferred"
      : event.type === "start" ? "executing" : event.type === "verify" ? "verifying"
      : event.type === "merge" ? "merged" : event.type === "duplicate" ? "duplicate" : "invalid";
    if (event.type === "merge" && current.status !== "verifying") throw new DomainError("INVALID_TRANSITION", "Only verifying opportunities can merge");
    if (current.status === nextStatus) {
      await this.audit(`rsi.opportunity.${event.type}`, current, actor, "reason" in event ? event.reason : undefined);
      return current;
    }
    if (!nextStatus || !allowed[current.status].includes(nextStatus)) throw new DomainError("INVALID_TRANSITION", `Cannot transition opportunity ${current.status} → ${nextStatus ?? event.type}`);
    if ((event.type === "reject" || event.type === "defer" || event.type === "invalidate" || event.type === "approve") && !("reason" in event && event.reason.trim())) throw new DomainError("INVALID_INPUT", "A decision reason is required");
    const next = RsiOpportunitySchema.parse({
      ...current, status: nextStatus, updatedAt: this.now(),
      decisionReason: "reason" in event ? event.reason : current.decisionReason,
      duplicateOf: event.type === "duplicate" ? event.canonicalId : current.duplicateOf,
      goalId: event.type === "merge" ? event.goalId : event.type === "start" ? event.goalId ?? current.goalId : current.goalId,
    });
    await this.options.store.write("opportunities", id, next);
    await this.audit(`rsi.opportunity.${event.type}`, next, actor, "reason" in event ? event.reason : undefined);
    return next;
  }

  async revalidate(opportunity: RsiOpportunity, context: { headSha: string; goalRevision?: number }): Promise<RsiOpportunity> {
    const stale = Boolean((opportunity.baselineSha && opportunity.baselineSha !== context.headSha) || (opportunity.goalRevision !== undefined && context.goalRevision !== undefined && opportunity.goalRevision !== context.goalRevision));
    if (!stale) return opportunity;
    const next = RsiOpportunitySchema.parse({ ...opportunity, status: "triaged", revalidationRequired: true, updatedAt: this.now() });
    await this.options.store.write("opportunities", next.id, next);
    await this.audit("rsi.opportunity.revalidate", next, "goal-agent");
    return next;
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
