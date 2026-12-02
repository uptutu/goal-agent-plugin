import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MaintenanceRun } from "../../shared/rsi-model";
import { ProjectConfigSchema, projectScope, type ProjectConfig } from "../../shared/project";
import { MaintenanceRunner } from "../memory/maintenance";
import { MemoryStore } from "../memory/store";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { RsiMaintenanceScheduler } from "./scheduler";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");
const SCOPE_OPS = projectScope("proj_ops");
const SCOPE_OPS_NIGHTLY = projectScope("proj_ops/nightly build");

const now = "2026-12-01T00:00:00.000Z";
function workspaceConfig(workspaceId: string): ProjectConfig {
  return ProjectConfigSchema.parse({
    schemaVersion: 3, scope: workspaceId, projectId: `paseo_${workspaceId}`, repoPath: "/repo", kind: "git",
    baseBranch: "main", boundAt: now, lastSeenAt: now, timezone: "UTC", conflictReason: null,
  });
}

async function scheduler(root: string) {
  const store = new StateStore(root);
  const runner = new MaintenanceRunner({ store, memoryStore: new MemoryStore({ projectStore: store }), now: () => now });
  const schedule = new RsiMaintenanceScheduler({ store, runner, now: () => now, weeklyMaintenanceDay: 2, monthlyMaintenanceDay: 1 });
  return { store, schedule };
}

describe("rsi maintenance scheduler", () => {
  it("persists weekly and monthly due keys per Workspace", async () => {
    const { store, schedule } = await scheduler(await mkdtemp(join(tmpdir(), "rsi-schedule-")));
    const workspace = workspaceConfig(SCOPE_A);
    await schedule.tick(workspace, now);
    await schedule.tick(workspace, now);
    expect(await store.list("maintenance-runs")).toHaveLength(2);
  });

  it("never writes raw path-like Workspace IDs to schedule filename keys", async () => {
    const { store, schedule } = await scheduler(await mkdtemp(join(tmpdir(), "rsi-schedule-")));
    const workspace = workspaceConfig(SCOPE_OPS_NIGHTLY);
    await schedule.tick(workspace, now);
    expect(await readdir(join(store.root, "rsi-schedule"))).toEqual([`${workspaceStateKey(SCOPE_OPS_NIGHTLY)}.json`]);
    const runs = await store.list<MaintenanceRun>("maintenance-runs");
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((run) => !run.id.includes(SCOPE_OPS))).toBe(true);
    expect(runs.every((run) => run.workspaceId === SCOPE_OPS_NIGHTLY)).toBe(true);
  });

  it("tracks maintenance schedules independently across Workspaces", async () => {
    const { store, schedule } = await scheduler(await mkdtemp(join(tmpdir(), "rsi-schedule-")));
    await schedule.tick(workspaceConfig(SCOPE_A), now);
    await schedule.tick(workspaceConfig(SCOPE_B), now);
    const keys = [`${workspaceStateKey(SCOPE_A)}.json`, `${workspaceStateKey(SCOPE_B)}.json`].sort();
    expect((await readdir(join(store.root, "rsi-schedule"))).sort()).toEqual(keys);
    expect(await store.list("maintenance-runs")).toHaveLength(4);
  });
});
