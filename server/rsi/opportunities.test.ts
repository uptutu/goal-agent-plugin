import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { RsiOpportunitySchema } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { OpportunityService, type NewOpportunity } from "./opportunities";

let store: StateStore;
let service: OpportunityService;
const now = "2026-12-01T00:00:00.000Z";
function newOpportunity(overrides: Partial<NewOpportunity> = {}): NewOpportunity {
  return {
    schemaVersion: 1, workspaceId: "wks_1", dimension: "logic", type: "logic", title: "Fix export boundary",
    summary: "Export fails on empty input", goalId: "goal_1", evidence: [{ kind: "test", ref: "test:export", summary: "regression reproduced" }],
    suggestedAcceptance: ["empty input returns an empty file"], paths: ["src/export.ts"], risk: "low", confidence: 0.9,
    value: 0.8, urgency: 0.6, effort: 0.3, goalAlignment: 0.9, dependencies: [], baselineSha: "a".repeat(40),
    goalRevision: 1, evidenceAt: now, createdBy: "goal-agent", ...overrides,
  };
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

  it("rejects direct merge without verification", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await expect(service.transition(opportunity.id, { type: "merge", goalId: "goal_1" })).rejects.toThrow(/verif/i);
  });

  it("computes an explainable score", async () => {
    const { opportunity } = await service.create(newOpportunity());
    expect(opportunity.score).toBeGreaterThan(0.7);
    expect(opportunity.scoreBreakdown).toHaveProperty("goalAlignment");
  });

  it("links an opportunity to its Goal without changing its stage", async () => {
    const { opportunity } = await service.create(newOpportunity({ goalId: undefined }));
    const linked = await service.transition(opportunity.id, { type: "link", goalId: "goal_9" });
    expect(linked).toMatchObject({ goalId: "goal_9", status: opportunity.status });
  });

  it("never links an opportunity to a second Goal and never repeats the link", async () => {
    const { opportunity } = await service.create(newOpportunity({ goalId: undefined }));
    await service.transition(opportunity.id, { type: "link", goalId: "goal_9" });
    await expect(service.transition(opportunity.id, { type: "link", goalId: "goal_9" })).resolves.toMatchObject({ goalId: "goal_9" });
    await expect(service.transition(opportunity.id, { type: "link", goalId: "goal_10" })).rejects.toThrow(/already belongs/i);
  });

  it("invalidates an opportunity whose Goal failed", async () => {
    const { opportunity } = await service.create(newOpportunity());
    await service.transition(opportunity.id, { type: "triage" });
    await service.transition(opportunity.id, { type: "approve", actor: "goal-agent", reason: "low risk" });
    await service.transition(opportunity.id, { type: "start", goalId: "goal_1" });
    const invalid = await service.transition(opportunity.id, { type: "invalidate", reason: "Goal failed" });
    expect(invalid.status).toBe("invalid");
  });
});
