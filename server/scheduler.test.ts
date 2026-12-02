import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type GoalRecord } from "../shared/model";
import { WorkspaceConfigSchema, type WorkspaceConfig } from "../shared/workspace";
import { StateStore } from "./state/store";
import { workspaceStateKey } from "./workspaces/key";
import { Scheduler } from "./scheduler";

let store: StateStore;
const now = () => "2026-12-01T01:00:00.000Z";
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "scheduler-"))); });

function workspaceConfig(workspaceId: string, overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return WorkspaceConfigSchema.parse({
    schemaVersion: 2, workspaceId, paseoProjectId: `paseo_${workspaceId}`, repoPath: "/repo", baseBranch: "main",
    boundAt: now(), lastSeenAt: now(), paused: false, ...overrides,
  });
}
async function seedWorkspace(workspaceId: string, overrides: Partial<WorkspaceConfig> = {}) {
  await store.write("workspace-configs", workspaceStateKey(workspaceId), workspaceConfig(workspaceId, overrides));
}
function goalRecord(id: string, status: string, workspaceId: string | undefined): GoalRecord {
  if (workspaceId) return GoalRecordSchema.parse({ schemaVersion: 2, id, workspaceId, kind: "product", status, rawInput: "x", specRevision: 1, createdAt: now() });
  return GoalRecordSchema.parse({ schemaVersion: 1, id, projectId: "legacy_project", kind: "product", status, rawInput: "x", specRevision: 1, createdAt: now() });
}
async function seedGoal(id: string, status = "approved", workspaceId: string | undefined = "wks_a") {
  const record = goalRecord(id, status, workspaceId);
  await store.write("goals", record.id, record);
  return record;
}
function liveLock(goalId: string, status = "pending") {
  return { executionId: `exec_${goalId}`, goalId, step: "run", leaseExpiresAt: "2026-12-01T02:00:00.000Z", status };
}

describe("Scheduler", () => {
  it("runs a goal with its own workspace config", async () => {
    await seedWorkspace("wks_a");
    const goalA = await seedGoal("goal_a");
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now }).tick();
    expect(run).toHaveBeenCalledWith("wks_a", expect.objectContaining({ id: goalA.id }));
  });

  it("claims a goal once across ticks", async () => {
    await seedWorkspace("wks_a");
    await seedGoal("goal_1");
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
    await scheduler.tick(); await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("recovers expired leases without pausing the goal", async () => {
    await seedWorkspace("wks_a");
    const goalA = await seedGoal("goal_1");
    await store.write("locks", goalA.id, { executionId: "old", goalId: goalA.id, step: "run", leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "unknown" });
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now, tickMs: 30_000 }).tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips paused, unavailable, and unmapped workspaces without confirming a lock", async () => {
    await seedWorkspace("wks_b", { paused: true });
    await seedWorkspace("wks_c");
    await seedGoal("goal_b", "approved", "wks_b");
    await seedGoal("goal_c", "approved", "wks_c");
    await seedGoal("goal_legacy", "approved", undefined);
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, isWorkspaceAvailable: async (workspaceId) => workspaceId !== "wks_c" });
    await scheduler.tick();
    expect(run).not.toHaveBeenCalled();
    for (const id of ["goal_b", "goal_c", "goal_legacy"]) expect(await store.read("locks", id)).toBeNull();
  });

  it("skips goals whose workspace has no persisted config", async () => {
    await seedGoal("goal_orphan", "approved", "wks_missing");
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now }).tick();
    expect(run).not.toHaveBeenCalled();
    expect(await store.read("locks", "goal_orphan")).toBeNull();
  });

  it("schedules goals in a workspace with a path-like id", async () => {
    await seedWorkspace("wks/path:like");
    await seedGoal("goal_a", "approved", "wks/path:like");
    const run = vi.fn().mockResolvedValue(undefined);
    const scan = vi.fn().mockResolvedValue(undefined);
    const nightly = vi.fn().mockResolvedValue(undefined);
    const maintenance = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run, scan, nightly, maintenance }, now }).tick();
    expect(run).toHaveBeenCalledWith("wks/path:like", expect.objectContaining({ id: "goal_a" }));
    for (const service of [scan, nightly, maintenance]) expect(service).toHaveBeenCalledWith("wks/path:like");
  });

  it("keeps one active goal per workspace", async () => {
    await seedWorkspace("wks_a");
    await seedWorkspace("wks_b");
    const first = await seedGoal("goal_1", "ready", "wks_a");
    await seedGoal("goal_2", "ready", "wks_a");
    await seedGoal("goal_3", "ready", "wks_b");
    await store.write("locks", first.id, liveLock(first.id));
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now }).tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("wks_b", expect.objectContaining({ id: "goal_3" }));
  });

  it("treats a live confirmed lock as busy while its Goal remains active", async () => {
    await seedWorkspace("wks_a");
    await seedWorkspace("wks_b");
    const active = await seedGoal("goal_active", "running", "wks_a");
    await seedGoal("goal_waiting", "ready", "wks_a");
    const other = await seedGoal("goal_other", "ready", "wks_b");
    await store.write("locks", active.id, liveLock(active.id, "confirmed"));
    const run = vi.fn().mockResolvedValue(undefined);

    await new Scheduler({ store, services: { run }, now }).tick();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("wks_b", expect.objectContaining({ id: other.id }));
  });

  it("does not let a confirmed lock for a terminal Goal block new work", async () => {
    await seedWorkspace("wks_a");
    const merged = await seedGoal("goal_merged", "merged", "wks_a");
    const waiting = await seedGoal("goal_waiting", "ready", "wks_a");
    await store.write("locks", merged.id, liveLock(merged.id, "confirmed"));
    const run = vi.fn().mockResolvedValue(undefined);

    await new Scheduler({ store, services: { run }, now }).tick();

    expect(run).toHaveBeenCalledWith("wks_a", expect.objectContaining({ id: waiting.id }));
  });

  it("allows read-only background work while blocking execution for non-Git Workspaces", async () => {
    await seedWorkspace("wks_dir");
    await seedGoal("goal_dir", "approved", "wks_dir");
    const run = vi.fn().mockResolvedValue(undefined);
    const scan = vi.fn().mockResolvedValue(undefined);

    await new Scheduler({
      store, services: { run, scan }, now,
      isWorkspaceAvailable: async () => true,
      isWorkspaceExecutable: async () => false,
    }).tick();

    expect(run).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledWith("wks_dir");
  });

  it("does not block goal ticks on a pending workspace scan", async () => {
    await seedWorkspace("wks_a");
    const scan = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    const scheduler = new Scheduler({ store, services: { run: vi.fn(), scan }, now });
    await scheduler.tick();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith("wks_a");
  });

  it("skips scan, nightly and maintenance for paused or unavailable workspaces", async () => {
    await seedWorkspace("wks_a", { paused: true });
    await seedWorkspace("wks_b");
    await seedWorkspace("wks_c");
    const scan = vi.fn().mockResolvedValue(undefined);
    const nightly = vi.fn().mockResolvedValue(undefined);
    const maintenance = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run: vi.fn(), scan, nightly, maintenance }, now, isWorkspaceAvailable: async (workspaceId) => workspaceId !== "wks_b" });
    await scheduler.tick();
    for (const service of [scan, nightly, maintenance]) {
      expect(service).toHaveBeenCalledTimes(1);
      expect(service).toHaveBeenCalledWith("wks_c");
    }
  });

  it("does not start paused, blocked or rejected goals", async () => {
    await seedWorkspace("wks_a");
    const run = vi.fn();
    for (const status of ["paused", "blocked", "rejected", "failed"]) {
      await seedGoal(`goal_${status}`, status);
      await new Scheduler({ store, services: { run }, now }).tick();
    }
    expect(run).not.toHaveBeenCalled();
  });
});
