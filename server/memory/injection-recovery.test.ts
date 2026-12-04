import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema, type WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema } from "../../shared/project";
import { MemoryRecordSchema } from "../../shared/rsi-model";
import { asCheckpointStore, EXECUTION_CHECKPOINT_COLLECTION, ExecutionCheckpointService } from "../execution/checkpoint";
import { PaseoExecutor, type MemoryContextBuilder } from "../execution/paseo";
import { runCommand } from "../security/command";
import { StateStore } from "../state/store";
import { formatMemoryContext, retrieveMemories } from "./retrieval";
import { MemoryStore } from "./store";
import { MEMORY_USAGE_COLLECTION, MemoryUsageService } from "./usage";

describe("confirmed injection recovery", () => {
  it.each(["counter", "trace"] as const)("repairs an interrupted %s write before reattaching without rebuilding context or creating an agent", async failure => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "injection-recovery-")));
    const memoryStore = new MemoryStore({ projectStore: store });
    const usage = new MemoryUsageService({ store, memoryStore });
    const now = "2026-12-03T00:00:00.000Z";
    const scope = "project:v1:alpha";
    const project = ProjectConfigSchema.parse({
      schemaVersion: 3, scope, projectId: "alpha", repoPath: "/repo", baseBranch: "main",
      boundAt: now, lastSeenAt: now,
    });
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2, id: "g1", workspaceId: scope, status: "running", rawInput: "Fix",
      createdAt: now, specHash: "spec1",
    });
    const run = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "r1", goalId: goal.id, ownerWorkspaceId: scope,
      workspaceId: "execution1", worktreePath: "/repo/.worktrees/goal-g1",
      baseSha: "a".repeat(40),
      attempt: 1, status: "running", startedAt: now, specHash: goal.specHash,
      plan: [{ id: "step1", title: "Fix", outcome: "Works", dependsOn: [], acceptanceIds: [], stopCondition: "Failure" }],
    });
    await memoryStore.write(MemoryRecordSchema.parse({
      schemaVersion: 1, id: "m1", scope: "project", workspaceId: scope, rule: "Run regression tests",
      reason: "Verified procedure", confidence: 0.8, status: "active", version: 1, createdAt: now, updatedAt: now,
    }));
    const checkpoints = new ExecutionCheckpointService({ store });
    await checkpoints.record(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: scope, executionWorkspaceId: run.workspaceId,
      worktreePath: run.worktreePath, providerLaunch: { provider: "custom/model" }, stage: "implementing",
    });
    const worker = {
      id: "worker1", waitForFinish: vi.fn(async () => ({ status: "idle", lastMessage: "done", error: null, final: null })),
      refresh: vi.fn(async () => ({ agent: { status: "idle" } })), lastUsage: null,
    };
    const createAgent = vi.fn(async () => worker);
    const gitDir = await mkdtemp(join(tmpdir(), "injection-recovery-git-"));
    const command = vi.fn(async (argv: string[], options?: { cwd?: string; timeoutMs?: number; exactStdout?: boolean }) => {
      if (argv[1] === "rev-parse" && argv.includes("--git-dir")) {
        return { exitCode: 0, stdout: gitDir, stderr: "", timedOut: false, durationMs: 1 };
      }
      if (argv[1] === "rev-parse") {
        return { exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut: false, durationMs: 1 };
      }
      if (argv[1] === "config" && argv.includes("--file")) return runCommand(argv, options);
      if (argv[1] === "config" && argv.includes("--get-all")) {
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
    });
    const paseo = {
      workspaces: { ref: vi.fn(() => ({ agents: { create: createAgent } })) },
      agents: { ref: vi.fn(() => worker) },
    };
    const memoryContext: MemoryContextBuilder = async (workspaceId, currentGoal, currentRun) => {
      const prepared = await usage.prepareSelection({
        workspaceId, goal: currentGoal, run: currentRun,
        memories: await retrieveMemories({ store: memoryStore, workspaceId, globalMemoryMode: "off" }),
      });
      return {
        context: formatMemoryContext(prepared.selected),
        references: prepared.selected.map(item => ({ memoryId: item.record.id, scope: item.record.scope, version: item.record.version })),
        onInjected: async () => { await prepared.recordInjection(); },
      };
    };
    const compareAndSwap = store.compareAndSwap.bind(store);
    const fault = vi.spyOn(store, "compareAndSwap").mockImplementation(async (...args) => {
      if (failure === "counter" && args[0] === "memories") throw new Error("Interrupted injection write");
      if (failure === "trace" && args[0] === "runs" && (args[3] as WorkflowRun).memoryTrace?.entries.length) {
        throw new Error("Interrupted injection write");
      }
      return compareAndSwap(...args);
    });
    await expect(new PaseoExecutor({
      paseo: paseo as never, command, checkpoint: asCheckpointStore(checkpoints), workspaceFor: async () => project, memoryContext,
    }).resumeRun(goal, run)).rejects.toThrow("Interrupted injection write");
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(1);
    expect(await checkpoints.get(run.id)).toMatchObject({
      implementationAgentId: worker.id,
      memoryInjection: { entries: [{ memoryId: "m1", scope: "project", version: 1 }] },
    });
    fault.mockRestore();
    const persistedRun = await store.read<WorkflowRun>("runs", run.id);
    expect(persistedRun?.memoryTrace).toBeUndefined();
    const pendingCheckpoint = await checkpoints.get(run.id);
    const foreignRecovery = vi.fn(async () => {});
    for (const [ownerWorkspaceId, expectedCode] of [
      ["project:v1:foreign", "EFFECT_UNKNOWN"],
      [undefined, "NOT_FOUND"],
    ] as const) {
      const conflictingCheckpoint = { ...pendingCheckpoint!, ownerWorkspaceId };
      if (ownerWorkspaceId === undefined) delete conflictingCheckpoint.ownerWorkspaceId;
      await store.write(EXECUTION_CHECKPOINT_COLLECTION, run.id, conflictingCheckpoint);
      await expect(new PaseoExecutor({
        paseo: paseo as never, checkpoint: asCheckpointStore(checkpoints), recoverMemoryInjection: foreignRecovery,
      }).resumeRun(goal, persistedRun!)).rejects.toMatchObject({ code: expectedCode });
      expect(foreignRecovery).not.toHaveBeenCalled();
    }
    await store.write(EXECUTION_CHECKPOINT_COLLECTION, run.id, pendingCheckpoint);
    const restartedUsage = new MemoryUsageService({ store, memoryStore });
    const rebuild = vi.fn(async (): Promise<string> => { throw new Error("Context must not be rebuilt"); });
    await expect(new PaseoExecutor({
      paseo: paseo as never, command, checkpoint: asCheckpointStore(checkpoints), workspaceFor: async () => project, memoryContext: rebuild,
      recoverMemoryInjection: async (currentGoal, currentRun, pending) => {
        await restartedUsage.recordInjectionReferences({
          workspaceId: scope, goal: currentGoal, run: currentRun,
          entries: pending.entries, specHash: pending.specHash, at: pending.at,
        });
      },
    }).resumeRun(goal, persistedRun!)).resolves.toMatchObject({ status: "idle" });
    expect(rebuild).not.toHaveBeenCalled();
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(command.mock.calls.filter(([argv]) => argv[1] === "rev-parse" && argv.includes("--git-dir")).length).toBeGreaterThanOrEqual(2);
    expect((await memoryStore.read("m1", "project"))?.usageCount).toBe(1);
    expect(await store.list(MEMORY_USAGE_COLLECTION)).toHaveLength(1);
    expect((await store.read<WorkflowRun>("runs", run.id))?.memoryTrace?.entries).toEqual([
      { memoryId: "m1", scope: "project", version: 1 },
    ]);
    expect((await checkpoints.get(run.id))?.memoryInjection).toBeNull();
  });
});
