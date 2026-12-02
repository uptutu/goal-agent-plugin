import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { detectSensitiveData, evaluatePromotion, findGlobalConflict, promoteMemory, purgeMemory } from "./promotion";

const now = "2026-12-01T00:00:00.000Z";
function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return { schemaVersion: 1, id: "m1", scope: "global-candidate", workspaceId: "wks_a", rule: "Run regression tests before claiming done", reason: "Missing verification", confidence: 0.9, tags: ["testing"], status: "candidate", version: 1, seenDates: ["2026-12-01", "2026-12-02", "2026-12-03"], projects: ["wks_a", "wks_b"], evidenceRefs: ["test:1"], fixRefs: ["fix:1"], sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now, ...overrides };
}

describe("memory promotion", () => {
  it("requires two distinct workspace IDs for global promotion", () => {
    const same = evaluatePromotion({ ...memory(), projects: ["wks_a", "wks_a"] });
    const different = evaluatePromotion({ ...memory(), projects: ["wks_a", "wks_b"] });
    expect(same.allowed).toBe(false);
    expect(different.allowed).toBe(true);
  });
  it("describes promotion thresholds in Workspace terms", () => {
    const decision = evaluatePromotion(memory({ projects: ["wks_a"] }));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toContain("two Workspaces");
  });
  it("requires three distinct dates", () => {
    expect(evaluatePromotion(memory({ seenDates: ["2026-12-01", "2026-12-01"] })).allowed).toBe(false);
    expect(evaluatePromotion(memory()).allowed).toBe(true);
  });
  it("blocks secrets and PII before global promotion", () => {
    expect(detectSensitiveData("token=supersecret user@example.com")).toEqual(expect.arrayContaining(["credential", "email"]));
    expect(evaluatePromotion(memory({ rule: "token=supersecret" })).allowed).toBe(false);
  });
  it("marks conflicting global rules for review instead of overwriting", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-conflict-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ id: "g1", scope: "global", status: "active", workspaceId: undefined }));
    expect(await findGlobalConflict(store, memory({ id: "m2" }))).toMatchObject({ id: "g1" });
    expect(await promoteMemory({ store, memory: memory({ id: "m2" }), now })).toMatchObject({ status: "conflicted" });
  });
  it("promotes to Host-level global memory without Workspace ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-promote-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    const promoted = await promoteMemory({ store, memory: memory(), now });
    expect(promoted.scope).toBe("global");
    expect(promoted.workspaceId).toBeUndefined();
    expect(promoted.projectId).toBeUndefined();
  });
  it("does not purge the global copy when the authorized root is project memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-purge-global-"));
    const projectStore = new StateStore(join(root, "project"));
    const globalStore = new StateStore(join(root, "global"));
    const store = new MemoryStore({ projectStore, globalStore });
    const candidate = memory({ scope: "project" });
    await store.write(candidate);
    await store.write({ ...candidate, scope: "global", workspaceId: undefined });
    await purgeMemory({ store, memory: candidate, actor: "paseo-client", reason: "remove" });
    expect(await projectStore.read("memories", candidate.id)).toBeNull();
    expect(await globalStore.read("memories", candidate.id)).not.toBeNull();
  });

  it("purges linked project copies when the authorized root is Host-level global memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-purge-global-"));
    const projectStore = new StateStore(join(root, "project"));
    const globalStore = new StateStore(join(root, "global"));
    const store = new MemoryStore({ projectStore, globalStore });
    const candidate = memory({ scope: "project" });
    const promoted = await store.write({ ...candidate, id: "global_copy", scope: "global", workspaceId: undefined, sourceMemoryIds: [candidate.id] });
    await store.write(candidate);
    await purgeMemory({ store, memory: promoted, actor: "paseo-client", reason: "remove" });
    expect(await projectStore.read("memories", candidate.id)).toBeNull();
    expect(await globalStore.read("memories", promoted.id)).toBeNull();
  });
  it("permanently purges content and keeps only a content-free audit event", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-purge-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    const record = memory({ scope: "project" });
    await store.write(record);
    await purgeMemory({ store, memory: record, actor: "paseo-client", reason: "remove" });
    expect(await store.read(record.id)).toBeNull();
    const events = await store.projectEvents("wks_a");
    expect(events.at(-1)).toMatchObject({ action: "memory.purge", details: { workspaceId: "wks_a", memoryScope: "project" } });
  });
  /**
   * Global memory has no Workspace owner, and `details.workspaceId` is read as an event's owner by
   * the scoped snapshot and `NightlyRunner`. Borrowing the purging Workspace's id would file a
   * Host-level purge into that Workspace's history, so the audit records no owner at all.
   */
  it("audits a global purge without claiming a Workspace owner", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-purge-global-audit-"));
    const projectStore = new StateStore(root);
    const store = new MemoryStore({ projectStore, globalStore: new StateStore(root) });
    const record = await store.write({ ...memory({ scope: "global" }), workspaceId: undefined });
    await purgeMemory({ store, memory: record, actor: "paseo-client", reason: "remove" });
    const audited = (await projectStore.list<{ action: string; details: Record<string, unknown> }>("events")).filter((event) => event.action === "memory.purge");
    expect(audited).toHaveLength(1);
    expect(audited[0].details).toMatchObject({ memoryScope: "global", memoryId: record.id });
    expect(audited[0].details).not.toHaveProperty("workspaceId");
  });
});
