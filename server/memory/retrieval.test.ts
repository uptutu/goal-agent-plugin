import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { formatMemoryContext, retrieveMemories, searchKnowledge } from "./retrieval";

const now = "2026-12-01T00:00:00.000Z";
function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return { schemaVersion: 1, id: "m1", scope: "project", workspaceId: "wks_a", rule: "Run the regression test before claiming done", reason: "Missing verification", confidence: 0.9, tags: ["testing", "debug"], status: "active", version: 1, seenDates: [now], projects: ["wks_a"], evidenceRefs: ["test:1"], fixRefs: [], sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now, ...overrides };
}

describe("memory retrieval", () => {
  it("prefers project memory over global memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await store.write(memory({ id: "g1", scope: "global", workspaceId: undefined, rule: "Global testing rule", projects: ["wks_a", "wks_b"] }));
    const result = await retrieveMemories({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", taskType: "debug", maxTokens: 1000 });
    expect(result[0].record.scope).toBe("project");
  });

  it("does not inject project memory from another workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await store.write(memory({ id: "m_b", workspaceId: "wks_b", rule: "Workspace B only rule" }));
    await store.write(memory({ id: "g1", scope: "global", workspaceId: undefined, rule: "Global testing rule", projects: ["wks_a", "wks_b"] }));
    const result = await retrieveMemories({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 1000 });
    const scoped = result.every((item) =>
      item.record.scope === "global" || item.record.workspaceId === "wks_a",
    );
    expect(scoped).toBe(true);
    expect(result.some((item) => item.record.id === "m_b")).toBe(false);
    expect(result.some((item) => item.record.id === "m1")).toBe(true);
  });

  it("does not inject global memory when disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ id: "g1", scope: "global", workspaceId: undefined }));
    const result = await retrieveMemories({ store, workspaceId: "wks_a", globalMemoryMode: "off", maxTokens: 1000 });
    expect(result).toEqual([]);
  });

  it("filters low-confidence memory before ranking", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ confidence: 0.2 }));
    expect(await retrieveMemories({ store, workspaceId: "wks_a", globalMemoryMode: "read-only" })).toEqual([]);
  });

  it("caps context and includes provenance", () => {
    const text = formatMemoryContext([{ record: memory(), score: 1, reasons: ["scope:project"], reason: "scope:project" }], 100);
    expect(text).toContain("m1");
    expect(text.length).toBeLessThan(500);
  });

  it("never injects a project-scoped global candidate as project memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ id: "c1", scope: "global-candidate", rule: "Candidate waiting for promotion" }));
    const result = await retrieveMemories({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 1000 });
    expect(result).toEqual([]);
  });

  it("does not change a memory record when it is read", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await retrieveMemories({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 1000 });
    const stored = await store.read("m1", "project");
    expect(stored?.usageCount).toBe(0);
    expect(stored?.lastUsedAt).toBeUndefined();
    expect(stored?.version).toBe(1);
  });
});

describe("knowledge search", () => {
  it("returns the selected records, their scores and reasons, and the matching context", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await store.write(memory({ id: "m2", rule: "Another rule", tags: ["release"] }));
    const result = await searchKnowledge({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", taskType: "debug", keywords: ["regression"], maxTokens: 1000 });

    expect(result.selected.map((item) => item.memoryId)).toEqual(["m1", "m2"]);
    expect(result.selected[0]).toMatchObject({ memoryId: "m1", scope: "project", version: 1, confidence: 0.9 });
    expect(result.selected[0].reasons).toEqual(expect.arrayContaining(["scope:project", "taskType", "keyword"]));
    expect(result.selected[0].score).toBeGreaterThan(result.selected[1].score);
    expect(result.context).toContain("m1");
    expect(result.context).toContain("m2");
    expect(result.usedTokens).toBeLessThanOrEqual(result.maxTokens);
  });

  it("keeps the context and the selected records in exact agreement inside the budget", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    for (let index = 0; index < 12; index += 1) {
      await store.write(memory({ id: `m${index}`, rule: `Rule number ${index} about regression testing` }));
    }
    const result = await searchKnowledge({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 120 });

    expect(result.selected.length).toBeGreaterThan(0);
    expect(result.selected.length).toBeLessThan(12);
    expect(result.usedTokens).toBeLessThanOrEqual(120);
    expect(result.context.length).toBeLessThanOrEqual(120 * 4);
    for (const item of result.selected) expect(result.context).toContain(`[${item.memoryId}|`);
    for (const id of ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]) {
      const inContext = result.context.includes(`[${id}|`);
      expect(inContext).toBe(result.selected.some((item) => item.memoryId === id));
    }
  });

  it("honours the global memory mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await store.write(memory({ id: "g1", scope: "global", workspaceId: undefined, rule: "Global rule", projects: ["wks_a", "wks_b"] }));

    const off = await searchKnowledge({ store, workspaceId: "wks_a", globalMemoryMode: "off", maxTokens: 1000 });
    expect(off.selected.map((item) => item.memoryId)).toEqual(["m1"]);

    const readOnly = await searchKnowledge({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 1000 });
    expect(readOnly.selected.map((item) => item.memoryId)).toContain("g1");
    expect(readOnly.globalMemoryMode).toBe("read-only");
  });

  it("does not change any memory record while searching", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await searchKnowledge({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 1000 });
    const stored = await store.read("m1", "project");
    expect(stored?.usageCount).toBe(0);
    expect(stored?.lastUsedAt).toBeUndefined();
  });

  it("injects nothing when the budget cannot even hold the context preamble", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    const result = await searchKnowledge({ store, workspaceId: "wks_a", globalMemoryMode: "read-only", maxTokens: 4 });
    expect(result.selected).toEqual([]);
    expect(result.context).toBe("");
    expect(result.usedTokens).toBe(0);
    expect(result.usedTokens).toBeLessThanOrEqual(result.maxTokens);
  });
});
