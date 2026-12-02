import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MaintenanceRun } from "../../shared/rsi-model";
import { WorkspaceConfigSchema, type WorkspaceConfig } from "../../shared/workspace";
import { MaintenanceRunner } from "../memory/maintenance";
import { MemoryStore } from "../memory/store";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { RsiMaintenanceScheduler } from "./scheduler";

const now = "2026-12-01T00:00:00.000Z";
function workspaceConfig(workspaceId: string): WorkspaceConfig {
  return WorkspaceConfigSchema.parse({
    schemaVersion: 2, workspaceId, paseoProjectId: `paseo_${workspaceId}`, repoPath: "/repo",
    baseBranch: "main", boundAt: now, lastSeenAt: now, timezone: "UTC",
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
    const workspace = workspaceConfig("wks_a");
    await schedule.tick(workspace, now);
    await schedule.tick(workspace, now);
    expect(await store.list("maintenance-runs")).toHaveLength(2);
  });

  it("never writes raw path-like Workspace IDs to schedule filename keys", async () => {
    const { store, schedule } = await scheduler(await mkdtemp(join(tmpdir(), "rsi-schedule-")));
    const workspace = workspaceConfig("wks_ops/nightly build");
    await schedule.tick(workspace, now);
    expect(await readdir(join(store.root, "rsi-schedule"))).toEqual([`${workspaceStateKey("wks_ops/nightly build")}.json`]);
    const runs = await store.list<MaintenanceRun>("maintenance-runs");
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((run) => !run.id.includes("wks_ops"))).toBe(true);
    expect(runs.every((run) => run.workspaceId === "wks_ops/nightly build")).toBe(true);
  });

  it("tracks maintenance schedules independently across Workspaces", async () => {
    const { store, schedule } = await scheduler(await mkdtemp(join(tmpdir(), "rsi-schedule-")));
    await schedule.tick(workspaceConfig("wks_a"), now);
    await schedule.tick(workspaceConfig("wks_b"), now);
    const keys = [`${workspaceStateKey("wks_a")}.json`, `${workspaceStateKey("wks_b")}.json`].sort();
    expect((await readdir(join(store.root, "rsi-schedule"))).sort()).toEqual(keys);
    expect(await store.list("maintenance-runs")).toHaveLength(4);
  });
});
