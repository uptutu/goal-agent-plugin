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
  return { schemaVersion: 1, id: "m1", scope: "global-candidate", projectId: "p1", rule: "Run regression tests before claiming done", reason: "Missing verification", confidence: 0.9, tags: ["testing"], status: "candidate", version: 1, seenDates: ["2026-12-01", "2026-12-02", "2026-12-03"], projects: ["p1", "p2"], evidenceRefs: ["test:1"], fixRefs: ["fix:1"], sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now, ...overrides };
}

describe("memory promotion", () => {
  it("requires two projects and three distinct dates", () => {
    expect(evaluatePromotion(memory({ projects: ["p1"] })).allowed).toBe(false);
    expect(evaluatePromotion(memory()).allowed).toBe(true);
  });
  it("blocks secrets and PII before global promotion", () => {
    expect(detectSensitiveData("token=supersecret user@example.com")).toEqual(expect.arrayContaining(["credential", "email"]));
    expect(evaluatePromotion(memory({ rule: "token=supersecret" })).allowed).toBe(false);
  });
  it("marks conflicting global rules for review instead of overwriting", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-conflict-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ id: "g1", scope: "global", status: "active", projectId: undefined }));
    expect(await findGlobalConflict(store, memory({ id: "m2" }))).toMatchObject({ id: "g1" });
    expect(await promoteMemory({ store, memory: memory({ id: "m2" }), now })).toMatchObject({ status: "conflicted" });
  });
  it("purges both project and global copies of a promoted memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-purge-global-"));
    const projectStore = new StateStore(join(root, "project"));
    const globalStore = new StateStore(join(root, "global"));
    const store = new MemoryStore({ projectStore, globalStore });
    const candidate = memory({ scope: "project" });
    await store.write(candidate);
    await store.write({ ...candidate, scope: "global", projectId: undefined });
    await purgeMemory({ store, memory: candidate, actor: "paseo-client", reason: "remove" });
    expect(await projectStore.read("memories", candidate.id)).toBeNull();
    expect(await globalStore.read("memories", candidate.id)).toBeNull();
  });
  it("permanently purges content and keeps only a content-free audit event", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-purge-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    const record = memory({ scope: "project" });
    await store.write(record);
    await purgeMemory({ store, memory: record, actor: "paseo-client", reason: "remove" });
    expect(await store.read(record.id)).toBeNull();
    const events = await store.projectEvents("p1");
    expect(events.at(-1)).toMatchObject({ action: "memory.purge", details: {} });
  });
});
