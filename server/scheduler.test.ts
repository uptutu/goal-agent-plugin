import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type GoalRecord } from "../shared/model";
import { ProjectConfigSchema, projectScope, type ProjectConfig } from "../shared/project";
import { StateStore } from "./state/store";
import { workspaceStateKey } from "./workspaces/key";
import { Scheduler } from "./scheduler";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");
const SCOPE_C = projectScope("proj_c");
const SCOPE_DIR = projectScope("proj_dir");
const SCOPE_MISSING = projectScope("proj_missing");
const SCOPE_PATH = projectScope("proj/path:like");

let store: StateStore;
const now = () => "2026-12-01T01:00:00.000Z";
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "scheduler-"))); });

function workspaceConfig(workspaceId: string, overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return ProjectConfigSchema.parse({
    schemaVersion: 3, scope: workspaceId, projectId: `paseo_${workspaceId}`, repoPath: "/repo", kind: "git", baseBranch: "main",
    boundAt: now(), lastSeenAt: now(), paused: false, conflictReason: null, ...overrides,
  });
}
async function seedWorkspace(workspaceId: string, overrides: Partial<ProjectConfig> = {}) {
  await store.write("project-configs", workspaceStateKey(workspaceId), workspaceConfig(workspaceId, overrides));
}
function goalRecord(id: string, status: string, workspaceId: string | undefined): GoalRecord {
  if (workspaceId) return GoalRecordSchema.parse({ schemaVersion: 2, id, workspaceId, kind: "product", status, rawInput: "x", specRevision: 1, createdAt: now() });
  return GoalRecordSchema.parse({ schemaVersion: 1, id, projectId: "legacy_project", kind: "product", status, rawInput: "x", specRevision: 1, createdAt: now() });
}
async function seedGoal(id: string, status = "approved", workspaceId: string | undefined = SCOPE_A) {
  const record = goalRecord(id, status, workspaceId);
  await store.write("goals", record.id, record);
  return record;
}
function liveLock(goalId: string, status = "pending") {
  return { executionId: `exec_${goalId}`, goalId, step: "run", leaseExpiresAt: "2026-12-01T02:00:00.000Z", status };
}

describe("Scheduler", () => {
  it("runs a goal with its own workspace config", async () => {
    await seedWorkspace(SCOPE_A);
    const goalA = await seedGoal("goal_a");
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now }).tick();
    expect(run).toHaveBeenCalledWith(SCOPE_A, expect.objectContaining({ id: goalA.id }));
  });

  it("claims a goal once across ticks", async () => {
    await seedWorkspace(SCOPE_A);
    await seedGoal("goal_1");
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
    await scheduler.tick(); await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("recovers expired leases without pausing the goal", async () => {
    await seedWorkspace(SCOPE_A);
    const goalA = await seedGoal("goal_1");
    await store.write("locks", goalA.id, { executionId: "old", goalId: goalA.id, step: "run", leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "unknown" });
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now, tickMs: 30_000 }).tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips paused, unavailable, and unmapped workspaces without confirming a lock", async () => {
    await seedWorkspace(SCOPE_B, { paused: true });
    await seedWorkspace(SCOPE_C);
    await seedGoal("goal_b", "approved", SCOPE_B);
    await seedGoal("goal_c", "approved", SCOPE_C);
    await seedGoal("goal_legacy", "approved", undefined);
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, isWorkspaceAvailable: async (workspaceId) => workspaceId !== SCOPE_C });
    await scheduler.tick();
    expect(run).not.toHaveBeenCalled();
    for (const id of ["goal_b", "goal_c", "goal_legacy"]) expect(await store.read("locks", id)).toBeNull();
  });

  it("skips goals whose workspace has no persisted config", async () => {
    await seedGoal("goal_orphan", "approved", SCOPE_MISSING);
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now }).tick();
    expect(run).not.toHaveBeenCalled();
    expect(await store.read("locks", "goal_orphan")).toBeNull();
  });

  it("schedules goals in a workspace with a path-like id", async () => {
    await seedWorkspace(SCOPE_PATH);
    await seedGoal("goal_a", "approved", SCOPE_PATH);
    const run = vi.fn().mockResolvedValue(undefined);
    const scan = vi.fn().mockResolvedValue(undefined);
    const nightly = vi.fn().mockResolvedValue(undefined);
    const maintenance = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run, scan, nightly, maintenance }, now }).tick();
    expect(run).toHaveBeenCalledWith(SCOPE_PATH, expect.objectContaining({ id: "goal_a" }));
    for (const service of [scan, nightly, maintenance]) expect(service).toHaveBeenCalledWith(SCOPE_PATH);
  });

  it("keeps one active goal per workspace", async () => {
    await seedWorkspace(SCOPE_A);
    await seedWorkspace(SCOPE_B);
    const first = await seedGoal("goal_1", "ready", SCOPE_A);
    await seedGoal("goal_2", "ready", SCOPE_A);
    await seedGoal("goal_3", "ready", SCOPE_B);
    await store.write("locks", first.id, liveLock(first.id));
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now }).tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: "goal_3" }));
  });

  it("treats a live confirmed lock as busy while its Goal remains active", async () => {
    await seedWorkspace(SCOPE_A);
    await seedWorkspace(SCOPE_B);
    const active = await seedGoal("goal_active", "running", SCOPE_A);
    await seedGoal("goal_waiting", "ready", SCOPE_A);
    const other = await seedGoal("goal_other", "ready", SCOPE_B);
    await store.write("locks", active.id, liveLock(active.id, "confirmed"));
    const run = vi.fn().mockResolvedValue(undefined);

    await new Scheduler({ store, services: { run }, now }).tick();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: other.id }));
  });

  it("does not let a confirmed lock for a terminal Goal block new work", async () => {
    await seedWorkspace(SCOPE_A);
    const merged = await seedGoal("goal_merged", "merged", SCOPE_A);
    const waiting = await seedGoal("goal_waiting", "ready", SCOPE_A);
    await store.write("locks", merged.id, liveLock(merged.id, "confirmed"));
    const run = vi.fn().mockResolvedValue(undefined);

    await new Scheduler({ store, services: { run }, now }).tick();

    expect(run).toHaveBeenCalledWith(SCOPE_A, expect.objectContaining({ id: waiting.id }));
  });

  it("allows read-only background work while blocking execution for non-Git Workspaces", async () => {
    await seedWorkspace(SCOPE_DIR);
    await seedGoal("goal_dir", "approved", SCOPE_DIR);
    const run = vi.fn().mockResolvedValue(undefined);
    const scan = vi.fn().mockResolvedValue(undefined);

    await new Scheduler({
      store, services: { run, scan }, now,
      isWorkspaceAvailable: async () => true,
      isWorkspaceExecutable: async () => false,
    }).tick();

    expect(run).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledWith(SCOPE_DIR);
  });

  it("does not block goal ticks on a pending workspace scan", async () => {
    await seedWorkspace(SCOPE_A);
    const scan = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    const scheduler = new Scheduler({ store, services: { run: vi.fn(), scan }, now });
    await scheduler.tick();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith(SCOPE_A);
  });

  it("skips scan, nightly and maintenance for paused or unavailable workspaces", async () => {
    await seedWorkspace(SCOPE_A, { paused: true });
    await seedWorkspace(SCOPE_B);
    await seedWorkspace(SCOPE_C);
    const scan = vi.fn().mockResolvedValue(undefined);
    const nightly = vi.fn().mockResolvedValue(undefined);
    const maintenance = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run: vi.fn(), scan, nightly, maintenance }, now, isWorkspaceAvailable: async (workspaceId) => workspaceId !== SCOPE_B });
    await scheduler.tick();
    for (const service of [scan, nightly, maintenance]) {
      expect(service).toHaveBeenCalledTimes(1);
      expect(service).toHaveBeenCalledWith(SCOPE_C);
    }
  });

  it("does not start paused, blocked or rejected goals", async () => {
    await seedWorkspace(SCOPE_A);
    const run = vi.fn();
    for (const status of ["paused", "blocked", "rejected", "failed"]) {
      await seedGoal(`goal_${status}`, status);
      await new Scheduler({ store, services: { run }, now }).tick();
    }
    expect(run).not.toHaveBeenCalled();
  });
});
