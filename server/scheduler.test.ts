import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type Effect, type GoalRecord, type WorkflowRun } from "../shared/model";
import { ProjectConfigSchema, projectScope, type ProjectConfig } from "../shared/project";
import { transitionGoal } from "./goals/lifecycle";
import { StateStore } from "./state/store";
import { workspaceStateKey } from "./workspaces/key";
import { Scheduler, type ExecutionLock } from "./scheduler";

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
  /**
   * A tick only claims a Goal; the dispatch runs in the global queue afterwards. `stop` waits
   * for that queue, so a test can assert on the dispatch without racing it.
   */
  it("runs a goal with its own workspace config", async () => {
    await seedWorkspace(SCOPE_A);
    const goalA = await seedGoal("goal_a");
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(run).toHaveBeenCalledWith(SCOPE_A, expect.objectContaining({ id: goalA.id }));
  });

  it("claims a goal once across ticks", async () => {
    await seedWorkspace(SCOPE_A);
    await seedGoal("goal_1");
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
    await scheduler.tick(); await scheduler.tick();
    await scheduler.stop();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("recovers expired leases without pausing the goal", async () => {
    await seedWorkspace(SCOPE_A);
    const goalA = await seedGoal("goal_1");
    await store.write("locks", goalA.id, { executionId: "old", goalId: goalA.id, step: "run", leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "unknown" });
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
    await scheduler.tick();
    await scheduler.stop();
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
    await scheduler.stop();
    expect(run).not.toHaveBeenCalled();
    for (const id of ["goal_b", "goal_c", "goal_legacy"]) expect(await store.read("locks", id)).toBeNull();
  });

  it("skips goals whose workspace has no persisted config", async () => {
    await seedGoal("goal_orphan", "approved", SCOPE_MISSING);
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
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
    const scheduler = new Scheduler({ store, services: { run, scan, nightly, maintenance }, now });
    await scheduler.tick();
    await scheduler.stop();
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
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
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

    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: other.id }));
  });

  it("does not let a confirmed lock for a terminal Goal block new work", async () => {
    await seedWorkspace(SCOPE_A);
    const merged = await seedGoal("goal_merged", "merged", SCOPE_A);
    const waiting = await seedGoal("goal_waiting", "ready", SCOPE_A);
    await store.write("locks", merged.id, liveLock(merged.id, "confirmed"));
    const run = vi.fn().mockResolvedValue(undefined);

    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();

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

  it("does not schedule a stale recovery request after a later pause or cancellation", async () => {
    await seedWorkspace(SCOPE_A);
    const run = vi.fn();
    for (const status of ["paused", "canceled"] as const) {
      const goal = await seedGoal(`goal_stopped_recovery_${status}`, status, SCOPE_A);
      await store.write("goals", goal.id, {
        ...goal,
        recoveryRequest: {
          id: `retry_${status}`, action: "retry-implementation", sourceRunId: "old_run",
          targetRunId: `attempt_${status}`, requestedAt: now(),
        },
      });
    }
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not dispatch archived or trashed Goals, including a Goal hidden in the queue", async () => {
    await seedWorkspace(SCOPE_A);
    const archived = await seedGoal("goal_archived", "failed", SCOPE_A);
    const trashed = await seedGoal("goal_trashed", "canceled", SCOPE_A);
    await store.write("goals", archived.id, { ...archived, archivedAt: now() });
    await store.write("goals", trashed.id, { ...trashed, deletedAt: now() });
    const run = vi.fn();
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(run).not.toHaveBeenCalled();
    expect(await store.read("locks", archived.id)).toBeNull();
    expect(await store.read("locks", trashed.id)).toBeNull();
  });

  /**
   * Execution stays globally serial: repositories, ports, databases, and verification
   * environments of two Projects must never be used at the same time.
 */
  it("runs one Goal at a time across Projects", async () => {
    await seedWorkspace(SCOPE_A);
    await seedWorkspace(SCOPE_B);
    await seedGoal("goal_a", "ready", SCOPE_A);
    await seedGoal("goal_b", "ready", SCOPE_B);
    let active = 0;
    let maxActive = 0;
    const run = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
 await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(run).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
  });

  /**
   * A Goal that waits for CI or for the veto window is revisited on the next normal tick. That
   * retry must never keep another Project from starting its own work.
   */
  it("does not let a waiting pull request starve another Project", async () => {
    await seedWorkspace(SCOPE_A);
    await seedWorkspace(SCOPE_B);
    const waiting = await seedGoal("goal_pr", "pr-open", SCOPE_A);
    await seedGoal("goal_b", "ready", SCOPE_B);
    await store.write("locks", waiting.id, {
      executionId: "exec_pr", goalId: waiting.id, step: "run",
      leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "confirmed", nextAttemptAt: "2026-12-01T00:30:00.000Z",
    });
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(run).toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: "goal_b" }));
    expect(run).toHaveBeenCalledWith(SCOPE_A, expect.objectContaining({ id: waiting.id }));
  });

  /**
   * The first tick must not hold the boot: the planner agent of that very tick waits for the
   * agent turn hook, which waits for the boot that started the tick.
   */
  it("starts without waiting for the first execution", async () => {
    await seedWorkspace(SCOPE_A);
    await seedGoal("goal_a", "ready", SCOPE_A);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = vi.fn(() => gate);
    const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
    // The boot returns while the execution is still running: the gate is never released before
    // `start` resolves, so a boot that waited for the execution could not return at all.
    await scheduler.start();
    release();
    await scheduler.stop();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("settles a finished Goal without an hour-long lease and schedules the next attempt", async () => {
    await seedWorkspace(SCOPE_A);
    const goal = await seedGoal("goal_a", "ready", SCOPE_A);
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    const lock = await store.read<ExecutionLock>("locks", goal.id);
    expect(lock?.status).toBe("confirmed");
    expect(Date.parse(lock!.leaseExpiresAt)).toBeLessThanOrEqual(Date.parse(now()));
    expect(lock?.nextAttemptAt).toBeTruthy();
  });

  it("releases the lease of a failed dispatch so the Project is not blocked", async () => {
    await seedWorkspace(SCOPE_A);
    const goal = await seedGoal("goal_a", "ready", SCOPE_A);
    const run = vi.fn().mockRejectedValue(new Error("provider down"));
    const scheduler = new Scheduler({ store, services: { run }, now });
    await scheduler.tick();
    await scheduler.stop();
    const lock = await store.read<ExecutionLock>("locks", goal.id);
    expect(lock?.status).toBe("failed");
    expect(Date.parse(lock!.leaseExpiresAt)).toBeLessThanOrEqual(Date.parse(now()));
  });

  it.each([
    { status: "verifying", retry: false },
    { status: "reviewing", retry: false },
    { status: "merging", retry: false },
    { status: "pr-open", retry: false },
    { status: "merged", retry: false },
    { status: "merged", retry: true },
    { status: "paused", retry: false },
    { status: "canceled", retry: false },
  ] as const)("settles a post-receipt write failure ($status, retry=$retry)", async ({ status, retry }) => {
    await seedWorkspace(SCOPE_A);
    const stopped = status === "paused" || status === "canceled";
    const goal = await seedGoal("goal_merge", stopped || status === "merged" ? "pr-open" : status);
    const run: WorkflowRun = {
      schemaVersion: 1, id: "run_merge", goalId: goal.id, ownerWorkspaceId: SCOPE_A, attempt: 2,
      status: "pr-open", currentStep: "checks", startedAt: now(), headSha: "a".repeat(40), agentIds: [], plan: [],
    };
    const previous = { ...run, id: "run_previous", attempt: 1, status: "failed", finishedAt: now() };
    const mergedAt = "2026-12-01T00:59:00.000Z";
    const receipt: Effect & { runId: string } = {
      schemaVersion: 1, id: `${goal.id}-merge`, goalId: goal.id, runId: run.id,
      kind: "merge", status: "confirmed", sha: "b".repeat(40), prNumber: 1, mergedAt,
    };
    const execute = vi.fn(async () => {
      await store.write("runs", previous.id, previous);
      await store.write("runs", run.id, run);
      await store.write("effects", receipt.id, receipt);
      if (status === "merged") {
        await store.write("goals", goal.id, { ...goal, status, mergedSha: receipt.sha, mergedAt });
      }
      if (stopped) {
        const compareAndSwap = store.compareAndSwap.bind(store);
        vi.spyOn(store, "compareAndSwap").mockImplementationOnce(async (collection, id, matches, next) => {
          expect(collection).toBe("goals");
          const stoppedGoal = transitionGoal(goal, { type: status === "paused" ? "pause" : "cancel" });
          await store.write("goals", goal.id, { ...stoppedGoal, revision: goal.revision + 1 });
          return compareAndSwap(collection, id, matches, next);
        });
      }
      if (retry) vi.spyOn(store, "compareAndSwap").mockRejectedValueOnce(new Error("repair write failed"));
      throw new Error("local write failed after merge receipt");
    });
    const scheduler = new Scheduler({ store, services: { run: execute }, now });

    await scheduler.tick();
    await scheduler.stop();
    if (retry || stopped) {
      expect(await store.read("runs", run.id)).toEqual(run);
      expect(await store.read("locks", goal.id)).toMatchObject({ status: "pending" });
      await scheduler.tick();
      await scheduler.stop();
    }

    const settledGoal = await store.read<GoalRecord>("goals", goal.id);
    const settledRun = await store.read<WorkflowRun>("runs", run.id);
    if (stopped) {
      expect(settledGoal).toMatchObject({ status, resumeStatus: goal.status, revision: goal.revision + 1 });
      expect(settledGoal).not.toHaveProperty("mergedSha");
      expect(settledRun).toEqual(run);
    } else {
      expect(settledGoal).toMatchObject({ status: "merged", mergedSha: receipt.sha, mergedAt, revision: goal.revision + Number(status !== "merged") });
      expect(settledRun).toMatchObject({ status: "merged", currentStep: "done", finishedAt: mergedAt });
    }
    expect(await store.read("runs", previous.id)).toEqual(previous);
    expect(await store.read("effects", receipt.id)).toEqual(receipt);
    expect(await store.read("locks", goal.id)).toMatchObject({ status: "confirmed", leaseExpiresAt: now() });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("records a scheduler exception against the active run without overwriting a concurrent pause", async () => {
    await seedWorkspace(SCOPE_A);
    const goal = await seedGoal("goal_a", "ready", SCOPE_A);
    const runService = vi.fn(async () => {
      await store.write("runs", "run_a", {
        schemaVersion: 1, id: "run_a", goalId: goal.id, attempt: 1,
        status: "running", agentIds: [], plan: [], currentStep: "planning", startedAt: now(),
      });
      await store.write("goals", goal.id, { ...goal, status: "paused", pausedAt: now() });
      throw new Error("late provider failure");
    });
    const scheduler = new Scheduler({ store, services: { run: runService }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "paused" });
    const pausedRun = await store.read<{ status: string; stopReason: string; finishedAt?: string }>("runs", "run_a");
    expect(pausedRun).toMatchObject({ status: "paused", stopReason: "Goal paused" });
    expect(pausedRun).not.toHaveProperty("finishedAt");
  });

  it("keeps an unconfirmed late Agent stop unfinished and records its known handle", async () => {
    await seedWorkspace(SCOPE_A);
    const goal = await seedGoal("goal_unknown_stop", "ready", SCOPE_A);
    const runService = vi.fn(async () => {
      await store.write("runs", "run_unknown", {
        schemaVersion: 1, id: "run_unknown", goalId: goal.id, attempt: 1,
        status: "canceled", agentIds: [], plan: [], currentStep: "implement",
        startedAt: now(), finishedAt: now(), stopReason: "Goal canceled",
      });
      await store.write("goals", goal.id, { ...goal, status: "canceled" });
      throw Object.assign(new Error("Late Agent late_agent could not be confirmed stopped (stop network unavailable)"), { code: "EFFECT_UNKNOWN" });
    });
    const scheduler = new Scheduler({ store, services: { run: runService }, now });
    await scheduler.tick();
    await scheduler.stop();

    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "canceled" });
    expect(await store.read<{
      status: string; stopReason: string; finishedAt?: string; agentIds?: string[];
    }>("runs", "run_unknown")).toMatchObject({
      status: "canceled", stopReason: expect.stringContaining("stop network unavailable"), agentIds: ["late_agent"],
    });
    expect(await store.read("runs", "run_unknown")).not.toHaveProperty("finishedAt");
  });

  /**
   * A Goal can wait in the queue behind another Project's execution. Whatever happened to it
   * in the meantime decides whether it may still start.
   */
  describe("queue eligibility", () => {
    async function queuedBehindABlockedRun(options: { isWorkspaceAvailable?: (scope: string) => Promise<boolean> } = {}) {
      await seedWorkspace(SCOPE_A);
      await seedWorkspace(SCOPE_B);
      const first = await seedGoal("goal_first", "approved", SCOPE_A);
      const second = await seedGoal("goal_second", "approved", SCOPE_B);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const run = vi.fn(async (_workspaceId: string, goal: GoalRecord) => {
        if (goal.id === first.id) await gate;
      });
      const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000, ...options });
      await scheduler.tick();
      return { scheduler, run, release, first, second };
    }

    it("does not start a Goal that was canceled while it waited in the queue", async () => {
      const { scheduler, run, release, second } = await queuedBehindABlockedRun();
      await store.write("goals", second.id, { ...second, status: "canceled" });
      release();
      await scheduler.stop();
      expect(run).not.toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: "goal_second" }));
      const lock = await store.read<ExecutionLock>("locks", second.id);
      expect(lock?.status).toBe("confirmed");
      expect(Date.parse(lock!.leaseExpiresAt)).toBeLessThanOrEqual(Date.parse(now()));
    });

    it("does not start a Goal whose Project was paused while it waited in the queue", async () => {
      const { scheduler, run, release, second } = await queuedBehindABlockedRun();
      await store.write("project-configs", workspaceStateKey(SCOPE_B), workspaceConfig(SCOPE_B, { paused: true }));
      release();
      await scheduler.stop();
      expect(run).not.toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: "goal_second" }));
    });

    it("does not start a Goal whose lock was reclaimed while it waited in the queue", async () => {
      const { scheduler, run, release, second } = await queuedBehindABlockedRun();
      await store.write("locks", second.id, { ...liveLock(second.id), executionId: "exec_reclaimed" });
      release();
      await scheduler.stop();
      expect(run).not.toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: "goal_second" }));
      const lock = await store.read<ExecutionLock>("locks", second.id);
      expect(lock?.executionId).toBe("exec_reclaimed");
    });

    it("does not start a Goal whose Project became unavailable while it waited in the queue", async () => {
      const gates = { available: true };
      const { scheduler, run, release, second } = await queuedBehindABlockedRun({
        isWorkspaceAvailable: async (scope: string) => (scope === SCOPE_B ? gates.available : true),
      });
      gates.available = false;
      release();
      await scheduler.stop();
      expect(run).not.toHaveBeenCalledWith(SCOPE_B, expect.objectContaining({ id: "goal_second" }));
      expect(second.id).toBeTruthy();
    });
  });
});
