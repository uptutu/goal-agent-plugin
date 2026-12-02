import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { MemoryRecord } from "../../shared/rsi-model";
import { ProjectConfigSchema, projectScope, type ProjectConfig } from "../../shared/project";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { MemoryStore } from "./store";
import { MaintenanceRunner, createSkillProposal } from "./maintenance";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");
const SCOPE_OPS = projectScope("proj_ops");
const SCOPE_OPS_WEEKLY = projectScope("proj_ops/weekly run");

let store: StateStore;
let memoryStore: MemoryStore;
const now = "2026-12-01T00:00:00.000Z";
function workspaceConfig(workspaceId: string): ProjectConfig {
  return ProjectConfigSchema.parse({
    schemaVersion: 3, scope: workspaceId, projectId: `paseo_${workspaceId}`, repoPath: "/repo", kind: "git",
    baseBranch: "main", boundAt: now, lastSeenAt: now, timezone: "UTC", conflictReason: null,
  });
}
const workspace = workspaceConfig(SCOPE_A);
const memory: MemoryRecord = { schemaVersion: 1, id: "m1", scope: "project", workspaceId: SCOPE_A, rule: "Run regression tests before claiming done", reason: "Missing verification", confidence: 0.9, tags: ["testing", "verification"], status: "active", version: 1, seenDates: ["2026-12-01", "2026-12-02", "2026-12-03"], projects: [SCOPE_A], evidenceRefs: ["test:1"], fixRefs: [], sourceMemoryIds: [], usageCount: 3, lastUsedAt: now, createdAt: now, updatedAt: now };
beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "maintenance-"));
  store = new StateStore(root);
  memoryStore = new MemoryStore({ projectStore: store });
});

describe("memory maintenance", () => {
  it("is idempotent for the same week and month", async () => {
    const runner = new MaintenanceRunner({ store, memoryStore, now: () => now });
    const first = await runner.runWeekly(workspace, "2026-W49");
    expect(first.workspaceId).toBe(SCOPE_A);
    expect(await runner.runWeekly(workspace, "2026-W49")).toEqual(first);
    const month = await runner.runMonthly(workspace, "2026-12");
    expect(month.workspaceId).toBe(SCOPE_A);
    expect(await runner.runMonthly(workspace, "2026-12")).toEqual(month);
  });
  it("creates a skill proposal only for repeated validated procedural memory", async () => {
    await memoryStore.write(memory);
    const proposal = await createSkillProposal({ store, memory, workspace });
    expect(proposal.status).toBe("awaiting-approval");
    expect(proposal.workspaceId).toBe(SCOPE_A);
    expect(proposal.sourceMemoryIds).toContain(memory.id);
  });
  it("does not auto-purge low-value memory", async () => {
    await memoryStore.write({ ...memory, id: "low", confidence: 0.2, usageCount: 0 });
    const run = await new MaintenanceRunner({ store, memoryStore, now: () => now }).runWeekly(workspace, "2026-W49");
    expect(run.purgedMemoryIds).toEqual([]);
    expect(run.cleanupCandidates).toContain("low");
  });
  it("reviews only the Workspace's own project memory", async () => {
    await memoryStore.write(memory);
    await memoryStore.write({ ...memory, id: "m_b", workspaceId: SCOPE_B, projects: [SCOPE_B], confidence: 0.2, usageCount: 0 });
    const run = await new MaintenanceRunner({ store, memoryStore, now: () => now }).runWeekly(workspace, "2026-W49");
    expect(run.cleanupCandidates).not.toContain("m_b");
    expect(run.summary).toContain("Reviewed 1 project memories");
  });
  it("never promotes two ownerless legacy memories into global memory", async () => {
    const globalStore = new StateStore(await mkdtemp(join(tmpdir(), "maintenance-global-")));
    const runtimeMemoryStore = new MemoryStore({ projectStore: store, globalStore });
    const legacyA: MemoryRecord = { ...memory, id: "m_legacy_a", workspaceId: undefined, projectId: SCOPE_A, projects: [SCOPE_A], evidenceRefs: ["test:1"], fixRefs: ["fix:1"] };
    const legacyB: MemoryRecord = { ...memory, id: "m_legacy_b", workspaceId: undefined, projectId: SCOPE_B, projects: [SCOPE_B], evidenceRefs: ["test:1"], fixRefs: ["fix:1"] };
    await runtimeMemoryStore.write(legacyA);
    await runtimeMemoryStore.write(legacyB);
    await new MaintenanceRunner({ store, memoryStore: runtimeMemoryStore, now: () => now }).runMonthly(workspace, "2026-12");
    expect(await globalStore.list("memories")).toEqual([]);
    expect(await store.read("memories", legacyA.id)).toMatchObject({ scope: "project" });
    expect(await store.read("memories", legacyB.id)).toMatchObject({ scope: "project" });
    expect(await store.read("memories", legacyA.id)).not.toHaveProperty("workspaceId");
    expect(await store.read("memories", legacyB.id)).not.toHaveProperty("workspaceId");
  });

  it("hashes path-like Workspace IDs in maintenance-run filename keys", async () => {
    const pathLike = workspaceConfig(SCOPE_OPS_WEEKLY);
    const runner = new MaintenanceRunner({ store, memoryStore, now: () => now });
    const run = await runner.runWeekly(pathLike, "2026-W49");
    expect(run.id).toBe(`maintenance_${workspaceStateKey(SCOPE_OPS_WEEKLY)}_weekly_2026-W49`);
    expect(run.id).not.toContain(SCOPE_OPS);
    expect(run.workspaceId).toBe(SCOPE_OPS_WEEKLY);
  });
});
