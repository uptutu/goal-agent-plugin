import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RsiAcceptanceCriterionSchema, RsiOpportunitySchema, rsiFindingKey } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { OpportunityService, type NewOpportunity } from "./opportunities";

let store: StateStore;
let service: OpportunityService;
const now = "2026-12-01T00:00:00.000Z";
function newOpportunity(overrides: Partial<NewOpportunity> = {}): NewOpportunity {
  return {
    schemaVersion: 1, workspaceId: "wks_1", dimension: "logic", type: "logic", title: "Fix export boundary",
    summary: "Export fails on empty input", evidence: [{ kind: "test", ref: "test:export", summary: "regression reproduced" }],
    suggestedAcceptance: ["empty input returns an empty file"], paths: ["src/export.ts"], risk: "low", confidence: 0.9,
    value: 0.8, urgency: 0.6, effort: 0.3, goalAlignment: 0.9, dependencies: [], baselineSha: "a".repeat(40),
    goalRevision: 1, evidenceAt: now, createdBy: "goal-agent", ...overrides,
  };
}

function freshObservation(overrides: Partial<NewOpportunity> = {}): NewOpportunity {
  return newOpportunity({
    baselineSha: "b".repeat(40), evidenceAt: new Date(Date.parse(now) + 1000).toISOString(),
    evidence: [{ kind: "test", ref: "test:export-v2", summary: "regression reproduced at new base" }],
    acceptance: [RsiAcceptanceCriterionSchema.parse({ id: "verify-new", description: "New export regression", kind: "objective_gate", command: ["npm", "test"] })],
    suggestedAcceptance: ["verify new export regression"], confidence: 1, ...overrides,
  });
}

function beforeNextCas(work: () => Promise<unknown>) {
  const compareAndSwap = store.compareAndSwap.bind(store);
  vi.spyOn(store, "compareAndSwap").mockImplementationOnce(async (collection, id, matches, next) => {
    await work();
    return compareAndSwap(collection, id, matches, next);
  });
}

async function proposeOpportunity(id: string) {
  await service.transition(id, { type: "triage" });
  return service.transition(id, { type: "propose" });
}

async function approveOpportunity(id: string) {
  await proposeOpportunity(id);
  return service.transition(id, { type: "approve", actor: "paseo-client", reason: "Approved for handoff" });
}

beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "opportunities-")));
  service = new OpportunityService({ store, now: () => now });
});

describe("OpportunityService", () => {
  it("deduplicates before creating a second opportunity", async () => {
    const first = await service.create(newOpportunity());
    const second = await service.create(newOpportunity());
    expect(second.duplicateOf).toBe(first.opportunity.id);
    expect(await store.list("opportunities")).toHaveLength(1);
  });

  it.each([undefined, "export.empty-input.failure"])("deduplicates translated findings by key (%s)", async findingKey => {
    const first = await service.create(newOpportunity({
      findingKey, evidence: [{ kind: "source", ref: "src/export.ts:40", summary: "empty input handling" }],
    }));
    const translated = await service.create(newOpportunity({
      findingKey: rsiFindingKey(first.opportunity), title: "修复导出边界", summary: "输入为空时导出失败",
      evidence: [{ kind: "source", ref: "src/export.ts:43", summary: "已复现导出问题" }],
    }));
    expect(translated.duplicateOf).toBe(first.opportunity.id);

    const distinct = await service.create(newOpportunity({
      findingKey: "export.slow-serializer", title: findingKey ? first.opportunity.title : "加快序列化",
      summary: "写入大量记录时序列化耗时过长",
    }));
    expect(distinct.duplicateOf).toBeUndefined();

    if (!findingKey) {
      const unrelated = await service.create(newOpportunity({
        findingKey: rsiFindingKey(first.opportunity), title: "修复 CSV 分隔符", summary: "引号内分隔符被错误切分",
        evidence: [{ kind: "test", ref: "test:csv-separator", summary: "已复现分隔符问题" }],
      }));
      expect(unrelated).toMatchObject({ opportunity: { findingKey: undefined } });
      expect(unrelated.duplicateOf).toBeUndefined();
    }
  });

  it("requires matching evidence anchors even when finding keys match", async () => {
    const first = await service.create(newOpportunity({
      findingKey: "export.boundary.failure",
      evidence: [{ kind: "source", ref: "src/export.ts:40", summary: "empty input handling" }],
    }));
    const unrelated = await service.create(newOpportunity({
      findingKey: "export.boundary.failure", title: "CSV separator handling",
      evidence: [{ kind: "source", ref: "src/export.ts:240", summary: "quoted separators are split" }],
    }));

    expect(unrelated.duplicateOf).toBeUndefined();
    expect(await store.list("opportunities")).toHaveLength(2);
    expect(first.opportunity.findingKey).toBe("export.boundary.failure");

    const moved = await service.create(newOpportunity({
      findingKey: "export.boundary.failure", dimension: "performance", type: "performance",
      paths: ["src/export-v2.ts"], evidence: [{ kind: "source", ref: "src/export.ts:40", summary: "empty input handling" }],
    }));
    expect(moved.duplicateOf).toBe(first.opportunity.id);
  });

  it("deduplicates simultaneous observations through the same store", async () => {
    const anotherService = new OpportunityService({ store, now: () => now });
    const [first, second] = await Promise.all([service.create(newOpportunity()), anotherService.create(newOpportunity())]);
    expect(second.duplicateOf).toBe(first.opportunity.id);
    expect(await store.list("opportunities")).toHaveLength(1);
  });

  it("requires matching dimensions, types and path sets for fingerprint and semantic matches", async () => {
    const { opportunity } = await service.create(newOpportunity({ paths: ["src/export.ts", "src/csv.ts"] }));
    const reordered = await service.create(freshObservation({ title: "Export boundary fix", paths: ["src/csv.ts", "src/export.ts", "src/csv.ts"] }));
    expect(reordered.duplicateOf).toBe(opportunity.id);
    const distinct: Partial<NewOpportunity>[] = [{ dimension: "performance" }, { type: "performance" }, { paths: ["src/export.ts"] }];
    for (const overrides of distinct) {
      const result = await service.create(newOpportunity({ paths: ["src/export.ts", "src/csv.ts"], ...overrides }));
      expect(result.duplicateOf).toBeUndefined();
      expect(result.opportunity.fingerprint).not.toBe(opportunity.fingerprint);
    }
    expect(await store.list("opportunities")).toHaveLength(4);
  });

  it("does not deduplicate opportunities across workspaces", async () => {
    const a = await service.create(newOpportunity({ workspaceId: "wks_a" }));
    const b = await service.create(newOpportunity({ workspaceId: "wks_b" }));
    expect(a.opportunity.id).not.toBe(b.opportunity.id);
    expect(b.duplicateOf).toBeUndefined();
    expect(await store.list("opportunities")).toHaveLength(2);
  });

  it("does not deduplicate an ownerless legacy opportunity through a colliding project id", async () => {
    const legacy = RsiOpportunitySchema.parse({
      schemaVersion: 1, id: "legacy_o", projectId: "wks_a", dimension: "logic", type: "logic",
      title: "Fix export boundary", summary: "Export fails on empty input",
      evidence: [{ kind: "test", ref: "test:export", summary: "regression reproduced" }],
      paths: ["src/export.ts"], risk: "low", confidence: 0.9, value: 0.8, urgency: 0.6, effort: 0.3,
      goalAlignment: 0.9, evidenceAt: now, fingerprint: "fp", createdAt: now, updatedAt: now,
    });
    await store.write("opportunities", legacy.id, legacy);
    const result = await service.create(newOpportunity({ workspaceId: "wks_a" }));
    expect(result.duplicateOf).toBeUndefined();
    expect(await store.list("opportunities")).toHaveLength(2);
  });

  it("does not match legacy opportunities owned by a different projectId", async () => {
    const legacy = RsiOpportunitySchema.parse({
      schemaVersion: 1, id: "legacy_o", projectId: "p_other", dimension: "logic", type: "logic",
      title: "Fix export boundary", summary: "Export fails on empty input",
      evidence: [{ kind: "test", ref: "test:export", summary: "regression reproduced" }],
      paths: ["src/export.ts"], risk: "low", confidence: 0.9, value: 0.8, urgency: 0.6, effort: 0.3,
      goalAlignment: 0.9, evidenceAt: now, fingerprint: "fp", createdAt: now, updatedAt: now,
    });
    await store.write("opportunities", legacy.id, legacy);
    const result = await service.create(newOpportunity({ workspaceId: "wks_a" }));
    expect(result.duplicateOf).toBeUndefined();
    expect(await store.list("opportunities")).toHaveLength(2);
  });

  it("returns a stale opportunity to triage when the baseline changed", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const next = await service.revalidate(opportunity, { headSha: "b".repeat(40), goalRevision: 1 });
    expect(next.status).toBe("triaged");
    expect(next.revalidationRequired).toBe(true);
  });

  it.each(["discovered", "triaged", "proposed"] as const)("refreshes fresh changed-base evidence while preserving %s", async (status) => {
    const { opportunity } = await service.create(newOpportunity());
    let prior = opportunity;
    if (status !== "discovered") prior = await service.transition(opportunity.id, { type: "triage" });
    if (status === "proposed") prior = await service.transition(opportunity.id, { type: "propose" });
    const input = freshObservation();
    const result = await service.create(input);
    expect(result.duplicateOf).toBe(opportunity.id);
    expect(result.opportunity).toMatchObject({
      status, baselineSha: input.baselineSha, evidenceAt: input.evidenceAt, evidence: input.evidence,
      acceptance: input.acceptance, suggestedAcceptance: input.suggestedAcceptance,
      revalidationRequired: false, createdAt: prior.createdAt,
    });
    expect(result.opportunity.score).toBeGreaterThan(prior.score);
    expect(result.opportunity.scoreBreakdown.confidence).toBeGreaterThan(prior.scoreBreakdown.confidence);
  });

  it("keeps stale changed-base evidence out of qualification until a fresh observation arrives", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const stale = await service.revalidate(opportunity, { headSha: "b".repeat(40) });
    const replay = await service.create(freshObservation({ evidenceAt: now }));
    expect(replay.opportunity).toEqual(stale);
    const missingBaseline = await service.create(freshObservation({ baselineSha: undefined }));
    expect(missingBaseline.opportunity).toEqual(stale);
    const refreshed = await service.create(freshObservation());
    expect(refreshed.opportunity).toMatchObject({ status: "triaged", revalidationRequired: false, baselineSha: "b".repeat(40) });
    const older = await service.create(freshObservation({ baselineSha: "a".repeat(40), evidenceAt: now }));
    expect(older.opportunity).toEqual(refreshed.opportunity);
  });

  it("keeps a proposal in place when revalidation marks it stale", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await service.transition(opportunity.id, { type: "triage" });
    const proposal = await service.transition(opportunity.id, { type: "propose" });
    const stale = await service.revalidate(proposal, { headSha: "b".repeat(40) });
    expect(stale).toMatchObject({ status: "proposed", revalidationRequired: true, baselineSha: opportunity.baselineSha });
  });

  it("refreshes fresh evidence at a changed source Goal revision", async () => {
    const { opportunity } = await service.create(newOpportunity({ sourceGoalId: "goal_source" }));
    const stale = await service.revalidate(opportunity, { headSha: opportunity.baselineSha!, goalRevision: 2 });
    expect(stale.revalidationRequired).toBe(true);
    const observation = freshObservation({ baselineSha: opportunity.baselineSha, sourceGoalId: "goal_source", goalRevision: 2 });
    const { opportunity: refreshed } = await service.create(observation);
    expect(refreshed).toMatchObject({
      goalRevision: 2, baselineSha: opportunity.baselineSha, sourceGoalId: "goal_source", revalidationRequired: false,
    });
  });

  it("retains a human rejection across revalidation and semantic duplicates", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const triaged = await service.transition(opportunity.id, { type: "triage" });
    const decided = await service.transition(opportunity.id, { type: "reject", reason: "Wait for product decision" }, "paseo-client");
    const duplicate = await service.create(freshObservation({ title: "Export boundary fix" }));
    expect(duplicate.duplicateOf).toBe(opportunity.id);
    expect(duplicate.opportunity).toEqual(decided);
    expect(await service.revalidate(triaged, { headSha: "b".repeat(40) })).toEqual(decided);
    await expect(service.transition(opportunity.id, { type: "triage" })).rejects.toThrow(/cannot transition/i);
    expect(await service.get(opportunity.id)).toEqual(decided);
  });

  it("refreshes a deferred finding without reopening it and allows only the person to approve it", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const proposed = await proposeOpportunity(opportunity.id);
    const deferred = await service.transition(opportunity.id, { type: "defer", reason: "Wait for product decision" }, "paseo-client");
    const input = freshObservation({ title: "Export boundary fix" });
    expect((await service.create({ ...input, evidenceAt: now })).opportunity).toEqual(deferred);
    expect(await service.revalidate(proposed, { headSha: input.baselineSha! })).toEqual(deferred);
    const duplicate = await service.create(input);
    expect(duplicate.duplicateOf).toBe(opportunity.id);
    expect(duplicate.opportunity).toMatchObject({
      status: "deferred", decisionReason: deferred.decisionReason, baselineSha: input.baselineSha, evidence: input.evidence,
      acceptance: input.acceptance, revalidationRequired: false,
    });
    await expect(service.transition(opportunity.id, { type: "triage" })).rejects.toThrow(/cannot transition/i);
    await expect(service.transition(opportunity.id, { type: "propose" })).rejects.toThrow(/cannot transition/i);
    await expect(service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "Auto-qualified" })).rejects.toThrow(/cannot transition/i);
    await expect(service.transition(opportunity.id, { type: "approve", actor: "paseo-client", reason: "Ready now" })).resolves.toMatchObject({
      status: "approved", decisionReason: "Ready now", baselineSha: input.baselineSha,
    });
  });

  it("keeps a linked opportunity intact through a later scan", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await approveOpportunity(opportunity.id);
    const linked = await service.transition(opportunity.id, { type: "link", goalId: "goal_linked" });
    expect((await service.create(freshObservation())).opportunity).toEqual(linked);
    expect(await service.revalidate(linked, { headSha: "b".repeat(40) })).toEqual(linked);
    await expect(service.transition(opportunity.id, { type: "triage" })).rejects.toThrow(/cannot transition/i);
  });

  it("preserves a concurrent human rejection when duplicate evidence attempts to refresh", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const triaged = await service.transition(opportunity.id, { type: "triage" });
    beforeNextCas(() => service.transition(opportunity.id, { type: "reject", reason: "Human veto" }, "paseo-client"));
    const duplicate = await service.create(freshObservation());
    expect(duplicate.opportunity).toMatchObject({ status: "rejected", decisionReason: "Human veto", evidence: triaged.evidence, baselineSha: triaged.baselineSha });
    expect(await service.get(opportunity.id)).toEqual(duplicate.opportunity);
  });

  it("preserves a concurrent human deferral when revalidation attempts to mark evidence stale", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const triaged = await service.transition(opportunity.id, { type: "triage" });
    beforeNextCas(() => service.transition(opportunity.id, { type: "defer", reason: "Wait for users" }, "paseo-client"));
    const current = await service.revalidate(triaged, { headSha: "b".repeat(40) });
    expect(current).toMatchObject({ status: "deferred", decisionReason: "Wait for users", revalidationRequired: false });
    expect(await service.get(opportunity.id)).toEqual(current);
  });

  it("rejects an auto-approval racing a human decision and leaves only the human audit event", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const proposed = await proposeOpportunity(opportunity.id);
    beforeNextCas(() => service.transition(opportunity.id, { type: "approve", actor: "paseo-client", reason: "Human approval" }, "paseo-client"));
    await expect(service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "Auto-qualified" }, "goal-agent", proposed)).rejects.toThrow(/opportunity changed/i);
    expect(await service.get(opportunity.id)).toMatchObject({ status: "approved", decisionReason: "Human approval" });
    const events = (await store.list<{ action: string; actor: string }>("events")).filter((item) => item.action === "rsi.opportunity.approve");
    expect(events).toEqual([expect.objectContaining({ actor: "paseo-client" })]);
  });

  it("rejects a qualified snapshot after evidence has changed at the same stage and time", async () => {
    const { opportunity } = await service.create(newOpportunity());
    const proposed = await proposeOpportunity(opportunity.id);
    const { opportunity: refreshed } = await service.create(freshObservation());
    expect(refreshed).toMatchObject({ status: proposed.status, updatedAt: proposed.updatedAt });
    await expect(service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "Auto-qualified" }, "goal-agent", proposed)).rejects.toThrow(/opportunity changed/i);
    expect(await service.get(opportunity.id)).toEqual(refreshed);
    await expect(service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "Auto-qualified" }, "goal-agent", refreshed)).resolves.toMatchObject({ status: "approved" });
  });

  it("rejects direct merge without verification", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await expect(service.transition(opportunity.id, { type: "merge", goalId: "goal_1" })).rejects.toThrow(/verif/i);
  });

  it("computes an explainable score", async () => {
    const { opportunity } = await service.create(newOpportunity());
    expect(opportunity.score).toBeGreaterThan(0.7);
    expect(opportunity.scoreBreakdown).toHaveProperty("goalAlignment");
  });

  it("requires approval before a new link and preserves the opportunity stage when linking", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await expect(service.transition(opportunity.id, { type: "link", goalId: "goal_9" })).rejects.toThrow(/cannot link/i);
    const approved = await approveOpportunity(opportunity.id);
    const linked = await service.transition(opportunity.id, { type: "link", goalId: "goal_9" });
    expect(linked).toMatchObject({ goalId: "goal_9", status: approved.status });
  });

  it("never links an opportunity to a second Goal and never repeats the link", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await approveOpportunity(opportunity.id);
    await service.transition(opportunity.id, { type: "link", goalId: "goal_9" });
    await expect(service.transition(opportunity.id, { type: "link", goalId: "goal_9" })).resolves.toMatchObject({ goalId: "goal_9" });
    await expect(service.transition(opportunity.id, { type: "link", goalId: "goal_10" })).rejects.toThrow(/already belongs/i);
  });

  it("keeps the first link when a competing handoff writes before its CAS", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await approveOpportunity(opportunity.id);
    beforeNextCas(() => service.transition(opportunity.id, { type: "link", goalId: "goal_winner" }));
    await expect(service.transition(opportunity.id, { type: "link", goalId: "goal_loser" })).rejects.toThrow(/opportunity changed/i);
    expect(await service.get(opportunity.id)).toMatchObject({ goalId: "goal_winner", status: "approved" });
  });

  it("accepts an identical concurrent link without adding a second audit event", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await approveOpportunity(opportunity.id);
    const link = { type: "link", goalId: "goal_winner" } as const;
    beforeNextCas(() => service.transition(opportunity.id, link));
    await expect(service.transition(opportunity.id, link)).resolves.toMatchObject({ goalId: "goal_winner" });
    const events = (await store.list<{ action: string }>("events")).filter((item) => item.action === "rsi.opportunity.link");
    expect(events).toHaveLength(1);
  });

  it("accepts an identical concurrent start without adding a second audit event", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await approveOpportunity(opportunity.id);
    await service.transition(opportunity.id, { type: "link", goalId: "goal_1" });
    const start = { type: "start", goalId: "goal_1" } as const;
    beforeNextCas(() => service.transition(opportunity.id, start));
    await expect(service.transition(opportunity.id, start)).resolves.toMatchObject({ goalId: "goal_1", status: "executing" });
    const events = (await store.list<{ action: string }>("events")).filter((item) => item.action === "rsi.opportunity.start");
    expect(events).toHaveLength(1);
  });

  it("allows linking during execution and refuses to reassign a Goal on start or merge", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await approveOpportunity(opportunity.id);
    await service.transition(opportunity.id, { type: "start" });
    await service.transition(opportunity.id, { type: "link", goalId: "goal_1" });
    await service.transition(opportunity.id, { type: "verify" });
    await expect(service.transition(opportunity.id, { type: "start", goalId: "goal_2" })).rejects.toThrow(/already belongs/i);
    await expect(service.transition(opportunity.id, { type: "merge", goalId: "goal_2" })).rejects.toThrow(/already belongs/i);
    await expect(service.transition(opportunity.id, { type: "merge", goalId: "goal_1" })).resolves.toMatchObject({ status: "merged", goalId: "goal_1" });
  });

  it.each(["reject", "defer", "invalidate", "approve"] as const)("requires a nonempty reason to %s", async (type) => {
    const { opportunity } = await service.create(newOpportunity());
    const current = await service.transition(opportunity.id, { type: "triage" });
    await expect(service.transition(opportunity.id, { type, actor: "paseo-client", reason: " \t" }, "paseo-client")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await service.get(opportunity.id)).toEqual(current);
  });

  it("invalidates an opportunity whose Goal failed", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await service.transition(opportunity.id, { type: "triage" });
    await service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "low risk" });
    await service.transition(opportunity.id, { type: "start", goalId: "goal_1" });
    const invalid = await service.transition(opportunity.id, { type: "invalidate", reason: "Goal failed" });
    expect(invalid.status).toBe("invalid");
  });

  it("invalidates a linked approved opportunity when its Goal fails before execution", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await service.transition(opportunity.id, { type: "triage" });
    await service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "low risk" });
    await expect(service.transition(opportunity.id, { type: "invalidate", reason: "Goal failed" })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await service.transition(opportunity.id, { type: "link", goalId: "goal_1" });
    const invalid = await service.transition(opportunity.id, { type: "invalidate", reason: "Goal failed" });
    expect(invalid).toMatchObject({ status: "invalid", goalId: "goal_1", decisionReason: "Goal failed" });
  });
});
