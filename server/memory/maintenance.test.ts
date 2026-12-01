import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectConfig } from "../../shared/model";
import type { MemoryRecord } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { MaintenanceRunner, createSkillProposal } from "./maintenance";
import { RsiMaintenanceScheduler } from "../rsi/scheduler";

let store: StateStore;
let memoryStore: MemoryStore;
const now = "2026-12-01T00:00:00.000Z";
const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "propose", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };
const memory: MemoryRecord = { schemaVersion: 1, id: "m1", scope: "project", projectId: "p1", rule: "Run regression tests before claiming done", reason: "Missing verification", confidence: 0.9, tags: ["testing", "verification"], status: "active", version: 1, seenDates: ["2026-12-01", "2026-12-02", "2026-12-03"], projects: ["p1"], evidenceRefs: ["test:1"], fixRefs: [], sourceMemoryIds: [], usageCount: 3, lastUsedAt: now, createdAt: now, updatedAt: now };
beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "maintenance-"));
  store = new StateStore(root);
  memoryStore = new MemoryStore({ projectStore: store });
});

describe("memory maintenance", () => {
  it("is idempotent for the same week and month", async () => {
    const runner = new MaintenanceRunner({ store, memoryStore, now: () => now });
    const first = await runner.runWeekly(project, "2026-W49");
    expect(await runner.runWeekly(project, "2026-W49")).toEqual(first);
    const month = await runner.runMonthly(project, "2026-12");
    expect(await runner.runMonthly(project, "2026-12")).toEqual(month);
  });
  it("creates a skill proposal only for repeated validated procedural memory", async () => {
    await memoryStore.write(memory);
    const proposal = await createSkillProposal({ store, memory, project });
    expect(proposal.status).toBe("awaiting-approval");
    expect(proposal.sourceMemoryIds).toContain(memory.id);
  });
  it("does not auto-purge low-value memory", async () => {
    await memoryStore.write({ ...memory, id: "low", confidence: 0.2, usageCount: 0 });
    const run = await new MaintenanceRunner({ store, memoryStore, now: () => now }).runWeekly(project, "2026-W49");
    expect(run.purgedMemoryIds).toEqual([]);
    expect(run.cleanupCandidates).toContain("low");
  });
  it("persists weekly and monthly due keys", async () => {
    const runner = new MaintenanceRunner({ store, memoryStore, now: () => now });
    const scheduler = new RsiMaintenanceScheduler({ store, runner, now: () => now, weeklyMaintenanceDay: 2, monthlyMaintenanceDay: 1 });
    await scheduler.tick(project, now);
    await scheduler.tick(project, now);
    expect(await store.list("maintenance-runs")).toHaveLength(2);
  });
});
