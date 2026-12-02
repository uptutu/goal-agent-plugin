import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRecordSchema, RsiOpportunitySchema, type RsiOpportunity } from "../shared/rsi-model";
import { StateStore } from "./state/store";
import { MemoryStore } from "./memory/store";
import { OpportunityService } from "./rsi/opportunities";
import { memoryPurge, opportunityDecision, policySuggestionDecision, skillDecision } from "./rsi-api";
import { DomainError } from "./errors";

let store: StateStore;
const now = "2026-12-01T00:00:00.000Z";
const opportunity = RsiOpportunitySchema.parse({ schemaVersion: 1, id: "o1", workspaceId: "wks_a", projectId: "p1", dimension: "logic", type: "logic", title: "Fix", summary: "Bug", status: "proposed", evidence: [{ kind: "test", ref: "t", summary: "repro" }], paths: ["src/x.ts"], risk: "low", confidence: 0.8, value: 0.8, urgency: 0.5, effort: 0.3, goalAlignment: 0.8, evidenceAt: now, fingerprint: "fp", createdAt: now, updatedAt: now });
const ownedOpportunity = RsiOpportunitySchema.parse({ ...opportunity, id: "o2", workspaceId: "wks_b", projectId: undefined });
/** Default gate for tests not exercising the paused/non-active path: always active. */
const activeGate = async () => undefined;
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-"))); });

describe("RSI API decisions", () => {
  it("requires a reason for opportunity rejection", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    await expect(opportunityDecision({ store, opportunities: new OpportunityService({ store, now: () => now }), workspaceId: "wks_a", opportunityId: "o1", decision: "reject", reason: "", requireActiveProject: activeGate })).rejects.toThrow(/reason/i);
  });
  it("hands an approved opportunity to execution", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    const executeOpportunity = vi.fn().mockResolvedValue({ id: "goal_1" });
    await opportunityDecision({ store, opportunities: new OpportunityService({ store, now: () => now }), workspaceId: "wks_a", opportunityId: "o1", decision: "approve", reason: "aligned", executeOpportunity, requireActiveProject: activeGate });
    expect(executeOpportunity).toHaveBeenCalledWith(expect.objectContaining({ id: "o1", status: "approved" }));
  });
  it("checks the opportunity before writing an approval", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    const opportunities = new OpportunityService({ store, now: () => now });
    const executeOpportunity = vi.fn();
    const validateOpportunity = vi.fn().mockRejectedValue(new Error("Evidence is stale"));
    await expect(opportunityDecision({
      store, opportunities, workspaceId: "wks_a", opportunityId: opportunity.id, decision: "approve", reason: "aligned",
      requireActiveProject: activeGate, validateOpportunity, executeOpportunity,
    })).rejects.toThrow("Evidence is stale");
    expect(validateOpportunity).toHaveBeenCalledWith(expect.objectContaining({ id: opportunity.id }));
    expect(executeOpportunity).not.toHaveBeenCalled();
    expect(await opportunities.get(opportunity.id)).toMatchObject({ status: "proposed" });
  });
  it("records manual decisions as paseo-client", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    await opportunityDecision({ store, opportunities: new OpportunityService({ store, now: () => now }), workspaceId: "wks_a", opportunityId: "o1", decision: "approve", reason: "aligned", requireActiveProject: activeGate });
    expect((await store.list<{ actor: string; action: string }>("events")).find((event) => event.action === "rsi.opportunity.decision")).toMatchObject({ actor: "paseo-client", action: "rsi.opportunity.decision" });
  });
});

describe("RSI API workspace ownership", () => {
  it("rejects an RSI decision for another workspace", async () => {
    await store.write("opportunities", ownedOpportunity.id, ownedOpportunity);
    await expect(opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_a", opportunityId: ownedOpportunity.id, decision: "reject", reason: "x", requireActiveProject: activeGate,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("decides an owned opportunity for the matching workspace", async () => {
    await store.write("opportunities", ownedOpportunity.id, ownedOpportunity);
    const decided = await opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_b", opportunityId: ownedOpportunity.id, decision: "reject", reason: "not aligned", requireActiveProject: activeGate,
    });
    expect(decided.status).toBe("rejected");
  });

  it("never approves an ownerless legacy opportunity through a colliding workspace id", async () => {
    const legacy = RsiOpportunitySchema.parse({ ...opportunity, id: "o_legacy", workspaceId: undefined, projectId: "wks_a" });
    await store.write("opportunities", legacy.id, legacy);
    const executeOpportunity = vi.fn().mockResolvedValue({ id: "goal_1" });
    await expect(opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_a", opportunityId: legacy.id, decision: "approve", reason: "aligned", executeOpportunity, requireActiveProject: activeGate,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(executeOpportunity).not.toHaveBeenCalled();
    expect(await store.read("opportunities", legacy.id)).toMatchObject({ status: "proposed" });
  });

  it("rejects a skill decision for another workspace", async () => {
    await store.write("skill-proposals", "s1", {
      schemaVersion: 1, id: "s1", workspaceId: "wks_b", sourceMemoryIds: [], title: "Skill", rationale: "r", content: "c",
      status: "awaiting-approval", createdAt: now, updatedAt: now,
    });
    await expect(skillDecision({ store, workspaceId: "wks_a", skillId: "s1", decision: "approve", reason: "ok" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects a policy suggestion decision for another workspace", async () => {
    await store.write("policy-suggestions", "ps1", {
      schemaVersion: 1, id: "ps1", workspaceId: "wks_b", metricEvidence: [], proposedChange: {}, expectedImpact: "faster",
      risk: "low", status: "proposed", createdAt: now, updatedAt: now,
    });
    await expect(policySuggestionDecision({ store, workspaceId: "wks_a", suggestionId: "ps1", decision: "approve", reason: "ok" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects purging another workspace's project memory", async () => {
    const memory = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "m1", scope: "project", workspaceId: "wks_b", rule: "rule", reason: "reason",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_b"], createdAt: now, updatedAt: now,
    });
    await store.write("memories", memory.id, memory);
    const memoryStore = new MemoryStore({ projectStore: store });
    await expect(memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: "m1", memoryScope: "project", reason: "cleanup" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await store.read("memories", "m1")).not.toBeNull();
  });

  it("never purges ownerless legacy project memory through a colliding workspace id", async () => {
    const memory = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "m_legacy", scope: "project", projectId: "wks_a", rule: "rule", reason: "reason",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: [], createdAt: now, updatedAt: now,
    });
    await store.write("memories", memory.id, memory);
    const memoryStore = new MemoryStore({ projectStore: store });
    await expect(memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: memory.id, memoryScope: "project", reason: "cleanup" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await store.read("memories", memory.id)).not.toBeNull();
  });

  it("purges Host-level global memory from any workspace with an explicit reason", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-global-")));
    const memory = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "g1", scope: "global", rule: "global rule", reason: "promoted",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_a", "wks_b"], createdAt: now, updatedAt: now,
    });
    await globalStore.write("memories", memory.id, memory);
    const memoryStore = new MemoryStore({ projectStore: store, globalStore });
    await expect(memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: "g1", memoryScope: "global", reason: "confirmed cleanup" })).resolves.toEqual({ ok: true });
    expect(await globalStore.read("memories", "g1")).toBeNull();
  });

  /**
   * Audit scope for a purge. `details.workspaceId` is the one field `server/snapshot.ts` and
   * `NightlyRunner` read as the event's *owner*, so a global purge recording the requesting
   * Workspace there reads as "wks_a owned this memory" — which is wrong: global memory is
   * Host-level and belongs to no Workspace. The event must say which scope was purged, and name
   * the requesting Workspace in a field that is not an ownership claim.
   */
  it("audits a global memory purge as Host-level, not as the requesting workspace's own", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-global-")));
    const memory = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "g3", scope: "global", rule: "global rule", reason: "promoted",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_a", "wks_b"], createdAt: now, updatedAt: now,
    });
    await globalStore.write("memories", memory.id, memory);
    await memoryPurge({ store, memoryStore: new MemoryStore({ projectStore: store, globalStore }), workspaceId: "wks_a", memoryId: "g3", memoryScope: "global", reason: "confirmed cleanup" });

    const audited = (await store.list<{ action: string; details: Record<string, unknown> }>("events")).filter((event) => event.action === "rsi.memory.purge");
    expect(audited).toHaveLength(1);
    expect(audited[0].details).toMatchObject({ memoryScope: "global", requestedFromWorkspaceId: "wks_a", memoryId: "g3" });
    // No ownership claim: a Host-level purge must not be attributed to one Workspace's history.
    expect(audited[0].details).not.toHaveProperty("workspaceId");
  });

  it("audits a project memory purge as owned by the purging workspace", async () => {
    const memory = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "p3", scope: "project", workspaceId: "wks_a", rule: "rule", reason: "reason",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_a"], createdAt: now, updatedAt: now,
    });
    await store.write("memories", memory.id, memory);
    await memoryPurge({ store, memoryStore: new MemoryStore({ projectStore: store }), workspaceId: "wks_a", memoryId: "p3", memoryScope: "project", reason: "cleanup" });

    const audited = (await store.list<{ action: string; details: Record<string, unknown> }>("events")).filter((event) => event.action === "rsi.memory.purge");
    expect(audited).toHaveLength(1);
    // Project memory genuinely is Workspace-owned, so the owner key stays and the scope is explicit.
    expect(audited[0].details).toMatchObject({ workspaceId: "wks_a", memoryScope: "project", memoryId: "p3" });
  });

  it("resolves duplicate IDs by scope, prefers global reads, and protects the other scope during project purge", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-global-")));
    const project = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "shared", scope: "project", workspaceId: "wks_b", rule: "project rule", reason: "local",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_b"], createdAt: now, updatedAt: now,
    });
    const global = MemoryRecordSchema.parse({ ...project, scope: "global", workspaceId: undefined, rule: "global rule" });
    await store.write("memories", project.id, project);
    await globalStore.write("memories", global.id, global);
    const memoryStore = new MemoryStore({ projectStore: store, globalStore });

    expect(await memoryStore.read(project.id)).toMatchObject({ scope: "global", rule: "global rule" });
    await expect(memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: "shared", memoryScope: "project", reason: "cleanup" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await store.read("memories", "shared")).not.toBeNull();
    expect(await globalStore.read("memories", "shared")).not.toBeNull();

    await memoryPurge({ store, memoryStore, workspaceId: "wks_b", memoryId: "shared", memoryScope: "project", reason: "cleanup" });
    expect(await store.read("memories", "shared")).toBeNull();
    expect(await globalStore.read("memories", "shared")).not.toBeNull();
  });

  it("does not purge a promoted global copy or its linked globals during a project purge", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-global-")));
    const project = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "m_project", scope: "project", workspaceId: "wks_a", rule: "project rule", reason: "local",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_a"], createdAt: now, updatedAt: now,
    });
    const promoted = MemoryRecordSchema.parse({ ...project, id: "m_global", scope: "global", workspaceId: undefined, sourceMemoryIds: [project.id] });
    await store.write("memories", project.id, project);
    await globalStore.write("memories", promoted.id, promoted);
    const memoryStore = new MemoryStore({ projectStore: store, globalStore });

    await memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: project.id, memoryScope: "project", reason: "cleanup" });

    expect(await store.read("memories", project.id)).toBeNull();
    expect(await globalStore.read("memories", promoted.id)).not.toBeNull();
    const audited = (await store.list<{ action: string; details: Record<string, unknown> }>("events")).filter((event) => event.action === "rsi.memory.purge");
    expect(audited.at(-1)?.details).toMatchObject({ memoryScope: "project", workspaceId: "wks_a", memoryId: project.id });
  });

  it("treats global purge as Host-level and removes linked project copies with a global-scoped audit", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-global-")));
    const project = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "m_project", scope: "project", workspaceId: "wks_b", rule: "project rule", reason: "local",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_b"], createdAt: now, updatedAt: now,
    });
    const promoted = MemoryRecordSchema.parse({ ...project, id: "m_global", scope: "global", workspaceId: undefined, sourceMemoryIds: [project.id] });
    await store.write("memories", project.id, project);
    await globalStore.write("memories", promoted.id, promoted);
    const memoryStore = new MemoryStore({ projectStore: store, globalStore });

    await memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: promoted.id, memoryScope: "global", reason: "confirmed cleanup" });

    expect(await globalStore.read("memories", promoted.id)).toBeNull();
    expect(await store.read("memories", project.id)).toBeNull();
    const audited = (await store.list<{ action: string; details: Record<string, unknown> }>("events")).filter((event) => event.action === "rsi.memory.purge");
    expect(audited.at(-1)?.details).toMatchObject({ memoryScope: "global", memoryId: promoted.id });
    expect(audited.at(-1)?.details).not.toHaveProperty("workspaceId");
  });

  it("rejects approving an opportunity on a paused or non-active workspace", async () => {
    await store.write("opportunities", ownedOpportunity.id, ownedOpportunity);
    const executeOpportunity = vi.fn().mockResolvedValue({ id: "goal_1" });
    const requireActiveProject = vi.fn().mockRejectedValue(new DomainError("INVALID_INPUT", "Workspace is paused and cannot start new work: wks_b"));
    await expect(opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_b", opportunityId: ownedOpportunity.id, decision: "approve", reason: "aligned",
      executeOpportunity, requireActiveProject,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(requireActiveProject).toHaveBeenCalledWith("wks_b");
    // The gate runs before the transition, so a blocked Workspace leaves no half-approved record.
    expect(executeOpportunity).not.toHaveBeenCalled();
    expect(await store.read<{ status: string }>("opportunities", ownedOpportunity.id)).toMatchObject({ status: "proposed" });
  });

  it("passes the active gate before executing an approved opportunity", async () => {
    await store.write("opportunities", ownedOpportunity.id, ownedOpportunity);
    const executeOpportunity = vi.fn().mockResolvedValue({ id: "goal_1" });
    const requireActiveProject = vi.fn().mockResolvedValue(undefined);
    const decided = await opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_b", opportunityId: ownedOpportunity.id, decision: "approve", reason: "aligned",
      executeOpportunity, requireActiveProject,
    });
    expect(requireActiveProject).toHaveBeenCalledWith("wks_b");
    expect(decided.status).toBe("approved");
    expect(executeOpportunity).toHaveBeenCalledWith(expect.objectContaining({ id: ownedOpportunity.id }));
  });

  it("checks ownership before the active gate, so a cross-Workspace approve cannot probe pause state", async () => {
    await store.write("opportunities", ownedOpportunity.id, ownedOpportunity);
    const requireActiveProject = vi.fn().mockResolvedValue(undefined);
    await expect(opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_a", opportunityId: ownedOpportunity.id, decision: "approve", reason: "aligned",
      requireActiveProject,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(requireActiveProject).not.toHaveBeenCalled();
  });

  it("keeps reject and defer available on a paused workspace for recovery", async () => {
    await store.write("opportunities", ownedOpportunity.id, ownedOpportunity);
    const requireActiveProject = vi.fn().mockRejectedValue(new DomainError("INVALID_INPUT", "Workspace is paused and cannot start new work: wks_b"));
    const decided = await opportunityDecision({
      store, opportunities: new OpportunityService({ store, now: () => now }),
      workspaceId: "wks_b", opportunityId: ownedOpportunity.id, decision: "reject", reason: "not aligned",
      requireActiveProject,
    });
    expect(decided.status).toBe("rejected");
    expect(requireActiveProject).not.toHaveBeenCalled();
  });

  it("still requires an explicit reason for global memory purge", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-global-")));
    const memory = MemoryRecordSchema.parse({
      schemaVersion: 1, id: "g2", scope: "global", rule: "global rule", reason: "promoted",
      evidenceRefs: [], fixRefs: [], seenDates: [], projects: ["wks_a", "wks_b"], createdAt: now, updatedAt: now,
    });
    await globalStore.write("memories", memory.id, memory);
    const memoryStore = new MemoryStore({ projectStore: store, globalStore });
    await expect(memoryPurge({ store, memoryStore, workspaceId: "wks_a", memoryId: "g2", memoryScope: "global", reason: "" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await globalStore.read("memories", "g2")).not.toBeNull();
  });
});
