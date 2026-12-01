import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type WorkflowRun } from "../shared/model";
import { StateStore } from "./state/store";
import { Scheduler } from "./scheduler";
import { WorkflowPipeline } from "./execution/pipeline";

let store: StateStore;
const now = () => "2026-12-01T01:00:00.000Z";
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "scheduler-"))); });
async function seed(status = "approved") {
  const goal = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_1", projectId: "project_1", kind: "product", status, rawInput: "x", specRevision: 1, createdAt: now() });
  await store.write("goals", goal.id, goal);
  return goal;
}

describe("Scheduler", () => {
  it("claims a goal once across ticks", async () => {
    await seed();
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
    await scheduler.tick(); await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("recovers expired leases without pausing the goal", async () => {
    const goal = await seed();
    await store.write("locks", goal.id, { executionId: "old", goalId: goal.id, step: "run", leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "unknown" });
    const run = vi.fn().mockResolvedValue(undefined);
    await new Scheduler({ store, services: { run }, now, tickMs: 30_000 }).tick();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("does not block goal ticks on a pending project scan", async () => {
    await store.write("projects", "project_1", { id: "project_1", paused: false });
    const scan = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    const scheduler = new Scheduler({ store, services: { run: vi.fn(), scan }, now });
    await scheduler.tick();
    expect(scan).toHaveBeenCalledTimes(1);
  });
  it("does not start paused, blocked or rejected goals", async () => {
    const run = vi.fn();
    for (const status of ["paused", "blocked", "rejected", "failed"]) {
      await seed(status);
      await new Scheduler({ store, services: { run }, now }).tick();
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe("WorkflowPipeline", () => {
  function fixtures() {
    const evidence = [{ schemaVersion: 1 as const, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review" as const, label: "review", status: "passed" as const, required: true, observedSha: "a".repeat(40), createdAt: now(), summary: "PASS" }];
    const executor = { startRun: vi.fn().mockImplementation(async (_project: unknown, _goal: unknown, run: WorkflowRun) => { run.worktreePath = "/tmp/worktree"; run.baseSha = "a".repeat(40); return { status: "idle", workspaceId: "ws", agentId: "agent", lastMessage: "done" }; }) };
    const verifier = { verify: vi.fn().mockResolvedValue(evidence) };
    const git = { changedPaths: vi.fn().mockResolvedValue(["src/export.ts"]), prepareBranch: vi.fn().mockResolvedValue({ branch: "goal/goal_1", headSha: "a".repeat(40) }), push: vi.fn().mockResolvedValue({ headSha: "a".repeat(40) }), remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
    const github = { createPr: vi.fn().mockResolvedValue({ number: 1, url: "https://example.test/pull/1", headSha: "a".repeat(40) }), waitForChecks: vi.fn().mockResolvedValue({ passed: true, checks: [] }), merge: vi.fn().mockResolvedValue({ mergedSha: "b".repeat(40), mergedAt: now() }) };
    return { evidence, executor, verifier, git, github };
  }
  const project = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "propose" as const, nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash" as const, rsiCooldownMinutes: 60 };
  it("does not create a PR when required evidence fails", async () => {
    const f = fixtures();
    f.verifier.verify.mockResolvedValue([{ ...f.evidence[0], status: "not_run" }]);
    const goal = await seed();
    const pipeline = new WorkflowPipeline({ store, executor: f.executor as never, verifier: f.verifier as never, git: f.git as never, github: f.github as never, now });
    const result = await pipeline.run(project, goal);
    expect(result.status).toBe("verification-failed");
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("blocks stale remote heads after review", async () => {
    const f = fixtures();
    f.git.push.mockResolvedValue({ headSha: "b".repeat(40) });
    const goal = await seed();
    const pipeline = new WorkflowPipeline({ store, executor: f.executor as never, verifier: f.verifier as never, git: f.git as never, github: f.github as never, now, reviewer: async () => "PASS" });
    await expect(pipeline.run(project, goal)).rejects.toThrow(/head changed/i);
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("blocks on permission and never creates a PR", async () => {
    const f = fixtures();
    f.executor.startRun.mockResolvedValue({ status: "permission", workspaceId: "ws", agentId: "agent", pendingPermissions: [] });
    const goal = await seed();
    const result = await new WorkflowPipeline({ store, executor: f.executor as never, verifier: f.verifier as never, git: f.git as never, github: f.github as never, now }).run(project, goal);
    expect(result.status).toBe("permission");
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
});
