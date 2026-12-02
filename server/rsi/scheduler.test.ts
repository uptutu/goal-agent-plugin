import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MaintenanceRun, RsiTrigger } from "../../shared/rsi-model";
import { ProjectConfigSchema, projectScope, type ProjectConfig } from "../../shared/project";
import { localDateKey } from "../learning/nightly";
import { MaintenanceRunner } from "../memory/maintenance";
import { MemoryStore } from "../memory/store";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { RsiScanCoordinator } from "./coordinator";
import { chooseRsiTrigger, recordRsiSchedule, RsiMaintenanceScheduler, type RsiSchedule } from "./scheduler";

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

describe("chooseRsiTrigger", () => {
  it("uses incremental when neither cadence is due", () => {
    expect(chooseRsiTrigger({ securityDue: false, deepDue: false, schedule: {} })).toBe("incremental");
  });

  it("compares deep review dates in the Workspace timezone", () => {
    const schedule = { lastDeepReviewAt: "2026-12-02T01:00:00.000Z", lastSecurityScan: "2026-12-01" };
    expect(chooseRsiTrigger({ securityDue: true, deepDue: true, schedule, timezone: "America/Los_Angeles" })).toBe("weekly");
  });

  it.each([
    { deepIntervalDays: 7, deepTurnDays: [0, 7] },
    { deepIntervalDays: 1, deepTurnDays: [0, 2, 4, 6, 8] },
  ])("gives both cadences turns over nine days with a $deepIntervalDays-day deep interval", async ({ deepIntervalDays, deepTurnDays }) => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-cadence-")));
    const workspace = ProjectConfigSchema.parse({ ...workspaceConfig(SCOPE_A), rsiCooldownMinutes: 1440 });
    const key = workspaceStateKey(workspace.scope);
    const start = Date.parse(now);
    const dayMs = 86_400_000;
    let instant = now;
    const coordinator = new RsiScanCoordinator({ store, now: () => instant });
    const triggers: RsiTrigger[] = [];

    for (let day = 0; day < 9; day++) {
      instant = new Date(start + day * dayMs).toISOString();
      const dateKey = localDateKey(instant, workspace.timezone);
      const result = await coordinator.run(workspace, async () => {
        const schedule = (await store.read<RsiSchedule>("rsi-schedule", key)) ?? {};
        const securityDue = schedule.lastSecurityScan !== dateKey;
        const deepDue = !schedule.lastDeepReviewAt || Date.parse(instant) - Date.parse(schedule.lastDeepReviewAt) >= deepIntervalDays * dayMs;
        const trigger = chooseRsiTrigger({ securityDue, deepDue, schedule, timezone: workspace.timezone });
        return { status: "complete", trigger };
      }, async ({ trigger }) => {
        if (trigger === "weekly") await recordRsiSchedule(store, workspace.scope, { lastDeepReviewAt: instant });
        if (trigger === "daily-security") await recordRsiSchedule(store, workspace.scope, { lastSecurityScan: dateKey });
      });
      expect(result).toMatchObject({
        status: "completed",
        report: { nextScanAt: new Date(start + (day + 1) * dayMs).toISOString() },
      });
      if (result.status === "completed") triggers.push(result.report.trigger);
    }

    expect(triggers).toEqual(Array.from({ length: 9 }, (_, day) =>
      deepTurnDays.includes(day) ? "weekly" : "daily-security"));
  });
});

describe("rsi maintenance scheduler", () => {
  it("preserves independently recorded scan and maintenance keys", async () => {
    const { store, schedule } = await scheduler(await mkdtemp(join(tmpdir(), "rsi-schedule-")));
    const workspace = workspaceConfig(SCOPE_A);
    await Promise.all([
      recordRsiSchedule(store, workspace.scope, { lastDeepReviewAt: now }),
      recordRsiSchedule(store, workspace.scope, { lastSecurityScan: now.slice(0, 10) }),
      schedule.tick(workspace, now),
    ]);
    expect(await store.read("rsi-schedule", workspaceStateKey(SCOPE_A))).toMatchObject({
      lastDeepReviewAt: now, lastSecurityScan: now.slice(0, 10), lastWeekly: expect.any(String), lastMonthly: expect.any(String),
    });
  });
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
