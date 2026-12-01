import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { formatMemoryContext, retrieveMemories } from "./retrieval";

const now = "2026-12-01T00:00:00.000Z";
function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return { schemaVersion: 1, id: "m1", scope: "project", projectId: "p1", rule: "Run the regression test before claiming done", reason: "Missing verification", confidence: 0.9, tags: ["testing", "debug"], status: "active", version: 1, seenDates: [now], projects: ["p1"], evidenceRefs: ["test:1"], fixRefs: [], sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now, ...overrides };
}

describe("memory retrieval", () => {
  it("prefers project memory over global memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory());
    await store.write(memory({ id: "g1", scope: "global", projectId: undefined, rule: "Global testing rule", projects: ["p1", "p2"] }));
    const result = await retrieveMemories({ store, projectId: "p1", globalMemoryMode: "read-only", taskType: "debug", maxTokens: 1000 });
    expect(result[0].record.scope).toBe("project");
  });

  it("does not inject global memory when disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ id: "g1", scope: "global", projectId: undefined }));
    const result = await retrieveMemories({ store, projectId: "p1", globalMemoryMode: "off", maxTokens: 1000 });
    expect(result).toEqual([]);
  });

  it("filters low-confidence memory before ranking", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-retrieval-"));
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await store.write(memory({ confidence: 0.2 }));
    expect(await retrieveMemories({ store, projectId: "p1", globalMemoryMode: "read-only" })).toEqual([]);
  });
  it("caps context and includes provenance", () => {
    const text = formatMemoryContext([{ record: memory(), score: 1, reason: "scope" }], 100);
    expect(text).toContain("m1");
    expect(text.length).toBeLessThan(500);
  });
});
