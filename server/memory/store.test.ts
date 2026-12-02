import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";

const now = "2026-12-01T00:00:00.000Z";
function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return { schemaVersion: 1, id: "m1", scope: "project", workspaceId: "wks_a", rule: "Rule", reason: "Reason", confidence: 0.9, tags: [], status: "active", version: 1, seenDates: [], projects: ["wks_a"], evidenceRefs: [], fixRefs: [], sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now, ...overrides };
}

describe("MemoryStore", () => {
  it("preserves corrupt global memory and fails loudly", async () => {
    const root = await mkdtemp(join(tmpdir(), "global-memory-"));
    await mkdir(join(root, "memories"));
    await writeFile(join(root, "memories", "bad.json"), "{broken");
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await expect(store.listGlobal()).rejects.toMatchObject({ code: "STATE_CORRUPT" });
    expect(await readFile(join(root, "memories", "bad.json"), "utf8")).toBe("{broken");
  });

  it("scopes project memory listing by workspaceId and ignores colliding legacy projectId records", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-store-"));
    const store = new MemoryStore({ projectStore: new StateStore(root) });
    await store.write(memory({ id: "m_a", workspaceId: "wks_a" }));
    await store.write(memory({ id: "m_b", workspaceId: "wks_b", projects: ["wks_b"] }));
    await store.write(memory({ id: "m_legacy", workspaceId: undefined, projectId: "wks_a" }));
    const ids = (await store.listProject("wks_a")).map((record) => record.id).sort();
    expect(ids).toEqual(["m_a"]);
  });

  it("excludes ownerless legacy memory from runtime all-project reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-store-"));
    const store = new MemoryStore({ projectStore: new StateStore(root) });
    await store.write(memory({ id: "m_owned", workspaceId: "wks_a" }));
    await store.write(memory({ id: "m_legacy", workspaceId: undefined, projectId: "wks_a" }));
    expect((await store.listAllProject()).map((record) => record.id)).toEqual(["m_owned"]);
  });

  it("audits global purges without a workspace owner even when legacy ids remain", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-store-"));
    const state = new StateStore(root);
    const store = new MemoryStore({ projectStore: state });
    await store.auditPurge(memory({ id: "g1", scope: "global", workspaceId: "wks_a", projectId: "wks_a" }), "cleanup");
    const audited = await state.list<{ action: string; details: Record<string, unknown> }>("events");
    expect(audited).toHaveLength(1);
    expect(audited[0].details).toEqual({ memoryScope: "global", memoryId: "g1" });
  });

  it("uses default-deny RSI policy settings", async () => {
    const { RsiPolicySchema } = await import("../../shared/rsi-model");
    expect(RsiPolicySchema.parse({})).toMatchObject({ enabled: false, maxAutoImplementationsPerCycle: 1, maxRisk: "low" });
  });
});
