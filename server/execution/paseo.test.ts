import { afterAll, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PaseoExecutor } from "./paseo";
import { runCommand } from "../security/command";
import type { ExecutionCheckpoint, ExecutionCheckpointUpdate } from "./checkpoint";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import { PROJECT_WORKFLOW_CONTRACT } from "../prompts/workflow";

const testGitRoot = join(tmpdir(), `goal-agent-test-${randomUUID()}`);
const worktreeGitDirs = new Map<string, string>();

const command = vi.fn(async (argv: string[], options?: { cwd?: string }) => {
  if (argv[0] === "git" && argv[1] === "rev-parse" && argv.includes("--git-common-dir")) {
    return { exitCode: 0, stdout: tmpdir(), stderr: "", timedOut: false, durationMs: 1 };
  }
  if (argv[0] === "git" && argv[1] === "rev-parse" && argv.includes("--git-dir")) {
    const cwd = options?.cwd ?? "";
    let gitDir = worktreeGitDirs.get(cwd);
    if (!gitDir) {
      gitDir = join(testGitRoot, String(worktreeGitDirs.size));
      worktreeGitDirs.set(cwd, gitDir);
    }
    return { exitCode: 0, stdout: gitDir, stderr: "", timedOut: false, durationMs: 1 };
  }
  if (argv[0] === "git" && argv[1] === "config" && argv.includes("--file")) return runCommand(argv);
  if (argv[0] === "git" && argv[1] === "config") {
    const readsConfig = argv.includes("--get") || argv.includes("--get-all") || argv.includes("--get-regexp");
    return { exitCode: readsConfig ? 1 : 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
  }
  return { exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut: false, durationMs: 1 };
});

afterAll(async () => rm(testGitRoot, { recursive: true, force: true }));

const workspaceA: ProjectConfig = ProjectConfigSchema.parse({
  schemaVersion: 3, scope: projectScope("proj_a"), projectId: "paseo_a", repoPath: "/repo-a", baseBranch: "main",
  boundAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T00:00:00.000Z",
});
const goalA = { id: "goal_1", spec: { title: "Export" }, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] } } as unknown as GoalRecord;
const makeRun = () => ({ id: "r1", goalId: goalA.id, attempt: 1, agentIds: [] }) as unknown as WorkflowRun;

function fakePaseo(status = "idle") {
  const wait = vi.fn().mockResolvedValueOnce({ status: "idle", final: null, error: null, lastMessage: JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }) }).mockResolvedValue({ status, final: null, error: null, lastMessage: "done" });
  const workspace = { id: "ws1", directory: "/repo-a/.worktrees/goal_1", agents: { create: vi.fn().mockResolvedValue({ id: "agent1", waitForFinish: wait, refresh: vi.fn().mockResolvedValue({ agent: { status: "idle" } }), lastUsage: null }) } };
  return {
    workspaces: { create: vi.fn().mockResolvedValue(workspace), ref: vi.fn().mockReturnValue(workspace), archive: vi.fn(), list: vi.fn().mockResolvedValue({ entries: [] }) },
    agents: { create: vi.fn(), ref: vi.fn() },
    providers: { waitForReady: vi.fn().mockResolvedValue({ entries: [{ provider: "custom", label: "Custom", status: "ready", enabled: true, models: [{ id: "model/with/slash", label: "Model", isSelectable: true }] }] }) },
    config: { get: vi.fn().mockResolvedValue({ config: { agentProfiles: [] } }) },
    workspace,
  };
}

describe("PaseoExecutor", () => {
  it("does not create a workspace after a stop request", async () => {
    const paseo = fakePaseo();
    const executor = new PaseoExecutor({ paseo: paseo as never, command, isStopped: async () => true });
    await expect(executor.startRun(workspaceA, goalA, makeRun())).rejects.toThrow(/paused, canceled, or rejected/i);
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
  });
  it("clears a durable launch intent when cancellation proves create was never called", async () => {
    const paseo = fakePaseo();
    let stopped = false;
    const updates: ExecutionCheckpointUpdate[] = [];
    const checkpoint = {
      record: vi.fn(async (_run: WorkflowRun, update: ExecutionCheckpointUpdate) => {
        updates.push(update);
        if (update.pendingAgentLaunch === "planner") stopped = true;
      }),
      get: vi.fn(async () => null),
    };
    const run = makeRun();
    const executor = new PaseoExecutor({ paseo: paseo as never, command, checkpoint, isStopped: async () => stopped });
    await expect(executor.startRun(workspaceA, goalA, run)).rejects.toThrow(/paused, canceled, or rejected/i);
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ pendingAgentLaunch: null, pendingAgentLaunchReason: null });
  });
  it("checks workflow readiness before creating an execution worktree", async () => {
    const paseo = fakePaseo();
    const workflowGate = vi.fn(async () => { throw new Error("Initialize the project workflow"); });
    await expect(new PaseoExecutor({ paseo: paseo as never, command, workflowGate }).startRun(workspaceA, goalA, makeRun())).rejects.toThrow("Initialize the project workflow");
    expect(workflowGate).toHaveBeenCalledWith(workspaceA, goalA);
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });
  it("injects the same workflow contract into planning and implementation", async () => {
    const paseo = fakePaseo();
    await new PaseoExecutor({ paseo: paseo as never, command }).startRun(workspaceA, goalA, makeRun());
    expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(2);
    for (const [request] of paseo.workspace.agents.create.mock.calls) {
      expect(request.prompt).toContain(PROJECT_WORKFLOW_CONTRACT);
    }
  });
  it("injects the workflow contract into a re-planned interrupted run", async () => {
    const paseo = fakePaseo();
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn();
    const workspaces = (paseo as unknown as { workspaces: { ref: (id: string) => unknown } }).workspaces;
    workspaces.ref = vi.fn().mockReturnValue(paseo.workspace);
    const run = { ...makeRun(), workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", baseSha: "a".repeat(40), plan: [], ownerWorkspaceId: projectScope("proj_a") } as WorkflowRun;
    await new PaseoExecutor({ paseo: paseo as never, command, workspaceFor: async () => workspaceA }).resumeRun(goalA, run);
    expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(2);
    for (const [request] of paseo.workspace.agents.create.mock.calls) expect(request.prompt).toContain(PROJECT_WORKFLOW_CONTRACT);
  });
  it("rechecks workflow readiness before continuing an interrupted plan or implementation", async () => {
    for (const stage of ["planner", "implementation"] as const) {
      const interrupted = stage === "planner" ? "planner" : "implementation-without-agent";
      const paseo = fakePaseo();
      const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
      agents.ref = vi.fn().mockReturnValue({ id: "agent_old", waitForFinish: vi.fn().mockResolvedValue({ status: "idle", final: null, error: null, lastMessage: interrupted === "planner" ? JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }) : "done" }) });
      const workspaces = (paseo as unknown as { workspaces: { ref: (id: string) => unknown } }).workspaces;
      workspaces.ref = vi.fn().mockReturnValue(paseo.workspace);
      const checkpoint = {
        record: vi.fn(async () => {}),
        get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
          schemaVersion: 1, runId: "r1", goalId: goalA.id, stage: interrupted === "planner" ? "planning" : "implementing",
          ...(interrupted === "planner" ? { plannerAgentId: "agent_old" } : { plannerAgentId: "agent_plan" }),
          executionWorkspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1",
          updatedAt: "2026-12-01T01:00:00.000Z",
        })),
      };
      const run = { ...makeRun(), workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", ownerWorkspaceId: projectScope("proj_a") } as WorkflowRun;
      const workflowGate = vi.fn(async () => { throw new Error("Workflow was removed"); });
      await expect(new PaseoExecutor({ paseo: paseo as never, command, checkpoint, workspaceFor: async () => workspaceA, workflowGate }).resumeRun(goalA, run)).rejects.toThrow("Workflow was removed");
      expect(workflowGate).toHaveBeenCalledTimes(1);
      expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    }
  });
  it("does not confirm memory injection when the launch guard refuses", async () => {
    const paseo = fakePaseo();
    const run = makeRun();
    const onInjected = vi.fn(async () => {});
    const checkpoint = { record: vi.fn(async () => {}), get: vi.fn(async () => null) };
    await expect(new PaseoExecutor({
      paseo: paseo as never, command, checkpoint,
      memoryContext: async () => ({ context: "validated memory", references: [], onInjected }),
      beforeAgentLaunch: async () => { throw new Error("Paused"); },
    }).startRun(workspaceA, goalA, run)).rejects.toThrow("Paused");
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(onInjected).not.toHaveBeenCalled();
    expect(run.memoryTrace).toBeUndefined();
    expect(checkpoint.record).toHaveBeenCalled();
    expect(run.workspaceId).toBe("ws1");
  });

  it("confirms injected context after agent creation and checkpoints its trace once", async () => {
    const paseo = fakePaseo();
    const run = makeRun();
    const onInjected = vi.fn(async () => {
      expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(1);
      run.memoryTrace = { schemaVersion: 1, entries: [{ memoryId: "m1", scope: "project", version: 1 }] };
    });
    const snapshots: WorkflowRun[] = [];
    const checkpoint = { record: vi.fn(async (current: WorkflowRun) => { snapshots.push(structuredClone(current)); }), get: vi.fn(async () => null) };
    await new PaseoExecutor({
      paseo: paseo as never, command, checkpoint,
      memoryContext: async () => ({ context: "validated memory", references: [{ memoryId: "m1", scope: "project", version: 1 }], onInjected }),
    }).startRun(workspaceA, goalA, run);
    expect(onInjected).toHaveBeenCalledTimes(1);
    expect(snapshots[0].memoryTrace).toBeUndefined();
    expect(snapshots.at(-1)?.memoryTrace?.entries).toHaveLength(1);
    expect(paseo.workspace.agents.create.mock.calls[0][0].prompt).toContain("validated memory");
  });
  it("creates an owned execution worktree", async () => {
    const paseo = fakePaseo();
    const run = makeRun();
    const result = await new PaseoExecutor({ paseo: paseo as never, command }).startRun(workspaceA, goalA, run);
    expect(paseo.workspaces.create).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          cwd: workspaceA.repoPath,
          baseBranch: workspaceA.baseBranch,
        }),
        metadata: expect.objectContaining({
          ownerWorkspaceId: projectScope("proj_a"),
          goalId: goalA.id,
        }),
      }),
    );
    expect(run.ownerWorkspaceId).toBe(projectScope("proj_a"));
    // The management scope owns the run, but the run still executes in the real ephemeral Paseo
    // Workspace. Rewriting `run.workspaceId` to the scope would make the run look like it ran in
    // a directory that does not exist.
    expect(run.workspaceId).toBe("ws1");
    expect(run.workspaceId).not.toBe(projectScope("proj_a"));
    expect(result.status).toBe("idle");
  });
  it("creates the worktree from the Workspace base branch, never a global default", async () => {
    const paseo = fakePaseo();
    const workspaceB = ProjectConfigSchema.parse({ ...workspaceA, scope: projectScope("proj_b"), repoPath: "/repo-b", baseBranch: "develop" });
    const run = makeRun();
    await new PaseoExecutor({ paseo: paseo as never, command }).startRun(workspaceB, goalA, run);
    expect(command).toHaveBeenCalledWith(["git", "rev-parse", "--verify", "--end-of-options", "refs/heads/develop^{commit}"], { cwd: "/repo-b" });
    expect(paseo.workspaces.create).toHaveBeenCalledWith(
      expect.objectContaining({ source: expect.objectContaining({ kind: "worktree", cwd: "/repo-b", baseBranch: "develop", branchName: "goal/goal_1" }) }),
    );
    expect(run.ownerWorkspaceId).toBe(projectScope("proj_b"));
  });
  it("stops and notifies on permission without answering it", async () => {
    const paseo = fakePaseo("permission");
    const notifier = vi.fn();
    const result = await new PaseoExecutor({ paseo: paseo as never, notifier, command }).startRun(workspaceA, goalA, makeRun());
    expect(result.status).toBe("permission");
    expect(notifier).toHaveBeenCalled();
    expect(paseo.agents.create).not.toHaveBeenCalled();
  });
  it("does not treat timeout as completion", async () => {
    const result = await new PaseoExecutor({ paseo: fakePaseo("timeout") as never, command }).startRun(workspaceA, goalA, makeRun());
    expect(result.status).toBe("timeout");
  });
  it("uses the Goal override for both planning and implementation when the Project default is unavailable", async () => {
    const paseo = fakePaseo();
    await new PaseoExecutor({ paseo: paseo as never, command }).startRun(
      { ...workspaceA, provider: "codex/unavailable" },
      { ...goalA, provider: "custom/model/with/slash" },
      makeRun(),
    );
    expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(2);
    for (const [request] of paseo.workspace.agents.create.mock.calls) {
      expect(request.config.provider).toBe("custom/model/with/slash");
    }
  });
  it("does not create an execution worktree for an unavailable Goal override", async () => {
    const paseo = fakePaseo();
    await expect(new PaseoExecutor({ paseo: paseo as never, command }).startRun(
      workspaceA,
      { ...goalA, provider: "missing/model" },
      makeRun(),
    )).rejects.toThrow(/unavailable/);
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
  });
  it("launches the selected automatic profile with its launch settings", async () => {
    const paseo = fakePaseo();
    (paseo.config.get as unknown as { mockResolvedValue: (value: unknown) => void }).mockResolvedValue({
      config: { agentProfiles: [{ provider: "custom", model: "model/with/slash", modeId: "plan", options: { service_tier: "flex" } }] },
    });
    await new PaseoExecutor({ paseo: paseo as never, command }).startRun({ ...workspaceA, provider: "automatic" }, goalA, makeRun());
    expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(2);
    for (const [request] of paseo.workspace.agents.create.mock.calls) {
      expect(request.config).toMatchObject({
        provider: "custom/model/with/slash",
        modeId: "plan",
        options: { service_tier: "flex" },
      });
      expect(request.config).not.toHaveProperty("featureValues");
    }
  });

  /**
   * The handles of a run are recorded as soon as they exist. The pipeline only writes the run
   * record when the execution returns, so a crash in between would leave nothing to continue
   * from.
   */
  it("records the worktree, the planner, and the implementation as they are created", async () => {
    const paseo = fakePaseo();
    const updates: ExecutionCheckpointUpdate[] = [];
    const checkpoint = { record: vi.fn(async (run: WorkflowRun, update: ExecutionCheckpointUpdate) => {
      expect(run.baseBranch).toBe(workspaceA.baseBranch);
      updates.push(update);
    }), get: vi.fn(async () => null) };
    await new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).startRun(workspaceA, goalA, makeRun());
    expect(updates[0]).toMatchObject({ ownerWorkspaceId: workspaceA.scope });
    expect(updates[0].executionWorkspaceId).toBeUndefined();
    const handleUpdates = updates.slice(1);
    expect(handleUpdates.map((update) => update.stage)).toEqual(["planning", "planning", "planning", "planning", "implementing", "implementing", "implementing"]);
    expect(handleUpdates[0]).toMatchObject({ executionWorkspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1" });
    expect(handleUpdates[1]).toMatchObject({ pendingAgentLaunch: "planner" });
    expect(handleUpdates[2]).toMatchObject({ plannerAgentId: "agent1", pendingAgentLaunch: null });
    expect(handleUpdates[4]).toMatchObject({ pendingAgentLaunch: "implementation" });
    expect(handleUpdates[5]).toMatchObject({ implementationAgentId: "agent1", pendingAgentLaunch: null });
  });

  it("archives a late Agent returned after cancellation before launching another stage", async () => {
    const paseo = fakePaseo();
    let stopped = false;
    let signalCreate!: () => void;
    let resolveCreate!: (agent: unknown) => void;
    const updates: ExecutionCheckpointUpdate[] = [];
    const checkpoint = {
      record: vi.fn(async (_run: WorkflowRun, update: ExecutionCheckpointUpdate) => { updates.push(update); }),
      get: vi.fn(async () => null),
    };
    const creating = new Promise<void>(resolve => { signalCreate = resolve; });
    const pendingAgent = new Promise(resolve => { resolveCreate = resolve; });
    const lateAgent = {
      id: "late_planner",
      refresh: vi.fn(async () => ({ agent: { status: "idle" } })),
      archive: vi.fn(async () => {}),
      waitForFinish: vi.fn(),
    };
    paseo.workspace.agents.create.mockImplementationOnce(() => {
      signalCreate();
      return pendingAgent as never;
    });
    const executor = new PaseoExecutor({
      paseo: paseo as never, command, isStopped: async () => stopped,
      checkpoint,
    });
    const execution = executor.startRun(workspaceA, goalA, makeRun());
    await creating;
    stopped = true;
    resolveCreate(lateAgent);
    await expect(execution).rejects.toThrow(/paused, canceled, or rejected/i);
    expect(lateAgent.archive).toHaveBeenCalledOnce();
    expect(paseo.workspace.agents.create).toHaveBeenCalledOnce();
    expect(updates.at(-1)).toMatchObject({ plannerAgentId: lateAgent.id, pendingAgentLaunch: null });
  });
  it("persists a late Agent identity and stop uncertainty while retaining launch intent", async () => {
    const paseo = fakePaseo();
    let stopped = false;
    let signalCreate!: () => void;
    let resolveCreate!: (agent: unknown) => void;
    const updates: ExecutionCheckpointUpdate[] = [];
    const checkpoint = {
      record: vi.fn(async (_run: WorkflowRun, update: ExecutionCheckpointUpdate) => { updates.push(update); }),
      get: vi.fn(async () => null),
    };
    const lateAgent = {
      id: "late_live_agent",
      refresh: vi.fn(async () => ({ agent: { status: "running" } })),
      archive: vi.fn(async () => { throw new Error("stop network unavailable"); }),
      waitForFinish: vi.fn(),
    };
    const creating = new Promise<void>(resolve => { signalCreate = resolve; });
    const pendingAgent = new Promise(resolve => { resolveCreate = resolve; });
    paseo.workspace.agents.create.mockImplementationOnce(() => { signalCreate(); return pendingAgent as never; });
    const executor = new PaseoExecutor({
      paseo: paseo as never, command, checkpoint, isStopped: async () => stopped,
    });
    const execution = executor.startRun(workspaceA, goalA, makeRun());
    await creating;
    stopped = true;
    resolveCreate(lateAgent);
    await expect(execution).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    expect(updates.at(-1)).toMatchObject({
      plannerAgentId: lateAgent.id,
      pendingAgentLaunchReason: expect.stringContaining("stop network unavailable"),
    });
    expect(updates.at(-1)?.pendingAgentLaunch).not.toBeNull();
  });

  it("keeps an unresolved launch intent when saving a created Agent handle fails", async () => {
    const paseo = fakePaseo();
    const snapshots: ExecutionCheckpointUpdate[] = [];
    let failedHandleWrite = false;
    const implementationAgent = {
      id: "implementation_live",
      refresh: vi.fn(async () => ({ agent: { status: "running" } })),
      archive: vi.fn(async () => {}),
      waitForFinish: vi.fn(),
    };
    paseo.workspace.agents.create.mockImplementationOnce(async () => ({
      id: "planner",
      waitForFinish: vi.fn().mockResolvedValue({
        status: "idle",
        lastMessage: JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }),
      }),
    } as never));
    paseo.workspace.agents.create.mockImplementationOnce(async () => implementationAgent as never);
    const checkpoint = {
      record: vi.fn(async (_run: WorkflowRun, update: ExecutionCheckpointUpdate) => {
        if (update.implementationAgentId && !failedHandleWrite) {
          failedHandleWrite = true;
          throw new Error("checkpoint handle write failed");
        }
        snapshots.push(update);
      }),
      get: vi.fn(async () => null),
    };
    await expect(new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).startRun(workspaceA, goalA, makeRun()))
      .rejects.toThrow(/may still be writing/i);
    expect(implementationAgent.archive).toHaveBeenCalledOnce();
    expect(snapshots).toContainEqual(expect.objectContaining({ pendingAgentLaunch: "implementation" }));
  });

  it("re-attaches to the implementation agent of an interrupted run", async () => {
    const paseo = fakePaseo();
    const handle = { id: "agent_impl", waitForFinish: vi.fn().mockResolvedValue({ status: "idle", final: null, error: null, lastMessage: "done" }) };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(handle);
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
        schemaVersion: 1, runId: "r1", goalId: goalA.id, implementationAgentId: "agent_impl",
        plannerAgentId: "agent_plan", stage: "implementing", updatedAt: "2026-12-01T01:00:00.000Z",
      })),
    };
    const result = await new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).resumeRun(goalA, makeRun());
    expect(agents.ref).toHaveBeenCalledWith("agent_impl");
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(result.status).toBe("idle");
  });
  it("continues a paused run with a new task after confirming the old session stopped", async () => {
    const paseo = fakePaseo();
    const oldAgent = {
      id: "agent_old",
      refresh: vi.fn().mockResolvedValue({ agent: { status: "idle" } }),
      waitForFinish: vi.fn(),
      archive: vi.fn(),
    };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(oldAgent);
    const workspaces = (paseo as unknown as { workspaces: { ref: (id: string) => unknown } }).workspaces;
    workspaces.ref = vi.fn().mockReturnValue(paseo.workspace);
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
        schemaVersion: 1, runId: "r1", goalId: goalA.id, implementationAgentId: "agent_old",
        providerLaunch: { provider: "custom/model" }, stage: "implementing",
        executionWorkspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1",
        updatedAt: "2026-12-01T01:00:00.000Z",
      })),
    };
    const run = {
      ...makeRun(), status: "paused", stopReason: "Goal paused",
      agentIds: ["agent_old"], workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1",
      ownerWorkspaceId: projectScope("proj_a"), plan: [{ id: "s1" }],
    } as unknown as WorkflowRun;
    const result = await new PaseoExecutor({
      paseo: paseo as never, command, checkpoint, workspaceFor: async () => workspaceA,
    }).resumeRun(goalA, run);
    expect(result.status).toBe("idle");
    expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(1);
    expect(paseo.workspace.agents.create.mock.calls[0][0].prompt).toContain("keep the code that is already there");
    expect(run.agentIds).toEqual(["agent_old", "agent1"]);
    expect(oldAgent.waitForFinish).not.toHaveBeenCalled();
  });
  it("does not start a second task when the previous session state is unknown", async () => {
    const paseo = fakePaseo();
    const oldAgent = {
      id: "agent_old",
      refresh: vi.fn().mockRejectedValue(new Error("Paseo unavailable")),
      waitForFinish: vi.fn(),
      archive: vi.fn(),
    };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(oldAgent);
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
        schemaVersion: 1, runId: "r1", goalId: goalA.id, implementationAgentId: "agent_old",
        providerLaunch: { provider: "custom/model" }, stage: "implementing",
        executionWorkspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1",
        updatedAt: "2026-12-01T01:00:00.000Z",
      })),
    };
    const run = {
      ...makeRun(), status: "paused", stopReason: "Goal paused",
      agentIds: ["agent_old"], workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1",
      ownerWorkspaceId: projectScope("proj_a"),
    } as unknown as WorkflowRun;
    await expect(new PaseoExecutor({
      paseo: paseo as never, command, checkpoint, workspaceFor: async () => workspaceA,
    }).resumeRun(goalA, run)).rejects.toThrow(/state.*cannot be confirmed/i);
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(oldAgent.waitForFinish).not.toHaveBeenCalled();
  });
  it("reports an unconfirmed archive instead of swallowing it after pause", async () => {
    vi.useFakeTimers();
    try {
      const paseo = fakePaseo();
      const oldAgent = {
        id: "agent_old",
        refresh: vi.fn().mockResolvedValue({ agent: { status: "running" } }),
        waitForFinish: vi.fn(() => new Promise(() => {})),
        archive: vi.fn().mockRejectedValue(new Error("archive refused")),
      };
      const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
      agents.ref = vi.fn().mockReturnValue(oldAgent);
      const checkpoint = {
        record: vi.fn(async () => {}),
        get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
          schemaVersion: 1, runId: "r1", goalId: goalA.id, implementationAgentId: "agent_old",
          stage: "implementing", updatedAt: "2026-12-01T01:00:00.000Z",
        })),
      };
      let stopChecks = 0;
      const executor = new PaseoExecutor({
        paseo: paseo as never, command, checkpoint,
        isStopped: async () => ++stopChecks >= 2,
      });
      const run = { ...makeRun(), agentIds: ["agent_old"] } as WorkflowRun;
      const result = executor.resumeRun(goalA, run);
      const rejected = expect(result).rejects.toThrow(/could not confirm the old agent stopped/i);
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      expect(oldAgent.archive).toHaveBeenCalledTimes(1);
      expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * A planner agent only reads, so an interrupted plan is continued instead of replayed: the plan
   * is taken from the agent that is still there and the implementation starts on top of it.
   */
  it.each([true, false])("rechecks authorization before implementing a recovered plan (allowed: %s)", async allowed => {
    const paseo = fakePaseo();
    const planner = { id: "agent_plan", waitForFinish: vi.fn().mockResolvedValue({ status: "idle", final: null, error: null, lastMessage: JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }) }) };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(planner);
    const workspaces = (paseo as unknown as { workspaces: { ref: (id: string) => unknown } }).workspaces;
    workspaces.ref = vi.fn().mockReturnValue(paseo.workspace);
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
        schemaVersion: 1, runId: "r1", goalId: goalA.id, plannerAgentId: "agent_plan",
        executionWorkspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", stage: "planning", updatedAt: "2026-12-01T01:00:00.000Z",
        providerLaunch: { provider: "custom/model/with/slash" },
      })),
    };
    const run = makeRun();
    run.workspaceId = "ws1";
    run.worktreePath = "/repo-a/.worktrees/goal_1";
    const beforeAgentLaunch = vi.fn(async () => {
      if (!allowed) throw new Error("RSI automatic execution was disabled");
    });
    const resumed = new PaseoExecutor({ paseo: paseo as never, command, checkpoint, beforeAgentLaunch }).resumeRun(goalA, run);
    if (allowed) {
      await expect(resumed).resolves.toMatchObject({ status: "idle" });
      expect(paseo.workspace.agents.create).toHaveBeenCalledTimes(1);
    } else {
      await expect(resumed).rejects.toThrow("RSI automatic execution was disabled");
      expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    }
    expect(agents.ref).toHaveBeenCalledWith("agent_plan");
    expect(beforeAgentLaunch).toHaveBeenCalledWith(goalA, run);
    expect(run.plan).toHaveLength(1);
  });

  it("starts an interrupted run over when it created nothing at all", async () => {
    const paseo = fakePaseo();
    const checkpoint = { record: vi.fn(async () => {}), get: vi.fn(async () => null) };
    const owned = { ...goalA, workspaceId: projectScope("proj_a") } as unknown as GoalRecord;
    const result = await new PaseoExecutor({ paseo: paseo as never, command, checkpoint, workspaceFor: async () => workspaceA }).resumeRun(owned, makeRun());
    expect(paseo.workspaces.create).toHaveBeenCalled();
    expect(result.status).toBe("idle");
  });

  /**
   * A run that predates the checkpoint still recorded its implementation agent. Starting a
   * second implementation agent would duplicate the work of an agent that may still be running.
   */
  it("re-attaches to the recorded agent of a run that has no checkpoint", async () => {
    const paseo = fakePaseo();
    const handle = { id: "agent_legacy", waitForFinish: vi.fn().mockResolvedValue({ status: "idle", final: null, error: null, lastMessage: "done" }) };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(handle);
    const checkpoint = { record: vi.fn(async () => {}), get: vi.fn(async () => null) };
    const run = { ...makeRun(), agentIds: ["agent_legacy"], workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1" } as unknown as WorkflowRun;
    const result = await new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).resumeRun(goalA, run);
    expect(agents.ref).toHaveBeenCalledWith("agent_legacy");
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(result.status).toBe("idle");
  });

  /**
   * A legacy run whose planner produced no parseable plan still only recorded its
   * implementation agent. It is continued, never replaced by a second implementation.
   */
  it("re-attaches to the recorded agent of a legacy run that has no plan", async () => {
    const paseo = fakePaseo();
    const handle = { id: "agent_legacy", waitForFinish: vi.fn().mockResolvedValue({ status: "idle", final: null, error: null, lastMessage: "done" }) };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(handle);
    const checkpoint = { record: vi.fn(async () => {}), get: vi.fn(async () => null) };
    const run = { ...makeRun(), agentIds: ["agent_legacy"], plan: [], workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1" } as unknown as WorkflowRun;
    const result = await new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).resumeRun(goalA, run);
    expect(agents.ref).toHaveBeenCalledWith("agent_legacy");
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(result.status).toBe("idle");
  });
  it("passes the goal and the run to the memory context builder", async () => {
    const paseo = fakePaseo();
    const run = makeRun();
    const memoryContext = vi.fn(async (_workspaceId: string, _goal: GoalRecord, built: WorkflowRun) => {
      built.memoryTrace = { schemaVersion: 1, entries: [{ memoryId: "m1", scope: "project", version: 1 }] };
      return "memory";
    });
    const checkpoint = { record: vi.fn(async () => {}), get: vi.fn(async () => null) };
    await new PaseoExecutor({ paseo: paseo as never, command, checkpoint, memoryContext }).startRun(workspaceA, goalA, run);

    expect(memoryContext).toHaveBeenCalledWith(projectScope("proj_a"), goalA, run);
    expect(run.memoryTrace?.entries).toEqual([{ memoryId: "m1", scope: "project", version: 1 }]);
  });

  it("passes the goal and the run to the memory context builder of a resumed run", async () => {
    const paseo = fakePaseo();
    const planner = { id: "agent_plan", waitForFinish: vi.fn().mockResolvedValue({ status: "idle", final: null, error: null, lastMessage: JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }) }) };
    const agents = (paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    agents.ref = vi.fn().mockReturnValue(planner);
    const workspaces = (paseo as unknown as { workspaces: { ref: (id: string) => unknown } }).workspaces;
    workspaces.ref = vi.fn().mockReturnValue(paseo.workspace);
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async (): Promise<ExecutionCheckpoint | null> => ({
        schemaVersion: 1, runId: "r1", goalId: goalA.id, plannerAgentId: "agent_plan",
        executionWorkspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", stage: "planning",
        updatedAt: "2026-12-01T01:00:00.000Z", providerLaunch: { provider: "custom/model/with/slash" },
      })),
    };
    const memoryContext = vi.fn(async () => "memory");
    const run = makeRun();
    run.ownerWorkspaceId = projectScope("proj_a");
    run.workspaceId = "ws1";
    run.worktreePath = "/repo-a/.worktrees/goal_1";
    await new PaseoExecutor({ paseo: paseo as never, command, checkpoint, memoryContext, workspaceFor: async () => workspaceA }).resumeRun(goalA, run);

    expect(memoryContext).toHaveBeenCalledWith(projectScope("proj_a"), goalA, run);
  });
  it("accepts an original worktree owner only through a continuous retry lineage", async () => {
    const paseo = fakePaseo();
    const goal = { ...goalA, specHash: "spec_current", workspaceId: projectScope("proj_a") } as GoalRecord;
    const root = {
      ...makeRun(), id: "root_run", goalId: goal.id, specHash: goal.specHash,
      ownerWorkspaceId: projectScope("proj_a"), workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1",
      agentIds: ["root_agent"],
    } as WorkflowRun;
    const source = {
      ...root, id: "retry_one", attempt: 2, retryOfRunId: root.id, agentIds: ["retry_one_agent"],
    } as WorkflowRun;
    const target = {
      ...root, id: "retry_two", attempt: 3, retryOfRunId: source.id, agentIds: [],
    } as WorkflowRun;
    const priorAgent = { id: "retry_one_agent", refresh: vi.fn(async () => ({ agent: { status: "idle" } })) };
    (paseo as unknown as { agents: { ref: ReturnType<typeof vi.fn> } }).agents.ref = vi.fn(() => priorAgent);
    (paseo as unknown as { workspaces: { ref: ReturnType<typeof vi.fn> } }).workspaces.ref = vi.fn(() => paseo.workspace);
    paseo.workspaces.list.mockResolvedValue({ entries: [{
      id: "ws1", workspaceDirectory: "/repo-a/.worktrees/goal_1",
      metadata: { goalId: goal.id, runId: root.id, ownerWorkspaceId: projectScope("proj_a"), specHash: goal.specHash },
    }] } as never);
    const result = await new PaseoExecutor({ paseo: paseo as never, command }).retryImplementation(
      workspaceA, goal, source, target, "retry after failure", [source, root],
    );
    expect(result.status).toBe("idle");
    expect(paseo.workspace.agents.create).toHaveBeenCalledOnce();
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
  });
  it("clears the automatic launch intent when the worktree becomes dirty before Agent creation", async () => {
    const paseo = fakePaseo();
    const source = {
      ...makeRun(), id: "original", specHash: "confirmed", headSha: "a".repeat(40),
      ownerWorkspaceId: workspaceA.scope, workspaceId: paseo.workspace.id, worktreePath: paseo.workspace.directory,
      agentIds: ["original_agent"],
    };
    const target: WorkflowRun = { ...source, id: "repair", retryOfRunId: source.id, automaticRepair: true, agentIds: [] };
    const goal: GoalRecord = {
      ...goalA, specHash: source.specHash, workspaceId: workspaceA.scope,
      recoveryRequest: {
        id: "automatic", action: "retry-implementation", sourceRunId: source.id, targetRunId: target.id,
        automaticRepair: true, requestedAt: "2026-12-01T00:00:00.000Z",
      },
    };
    paseo.agents.ref.mockReturnValue({ id: source.agentIds[0], refresh: async () => ({ agent: { status: "idle" } }) });
    paseo.workspaces.list.mockResolvedValue({ entries: [{
      id: source.workspaceId, workspaceDirectory: source.worktreePath,
      metadata: { goalId: goal.id, runId: source.id, ownerWorkspaceId: workspaceA.scope, specHash: goal.specHash },
    }] } as never);
    let dirty = false;
    const checkpoint = {
      record: vi.fn(async (_run: WorkflowRun, update: ExecutionCheckpointUpdate) => {
        if (update.pendingAgentLaunch === "implementation") dirty = true;
      }),
      get: vi.fn(async () => null),
    };
    const executor = new PaseoExecutor({
      paseo: paseo as never, checkpoint,
      command: async (argv, options) => argv[1] === "diff" && dirty
        ? { exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1 }
        : command(argv, options),
    });
    await expect(executor.retryImplementation(workspaceA, goal, source, target, "reproduce the failure"))
      .rejects.toMatchObject({ code: "HEAD_CHANGED" });
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
    expect(checkpoint.record.mock.lastCall?.[1]).toMatchObject({ pendingAgentLaunch: null });
  });
  it("rejects a retry lineage that skips its declared parent", async () => {
    const paseo = fakePaseo();
    const goal = { ...goalA, specHash: "spec_current" } as GoalRecord;
    const source = {
      ...makeRun(), id: "retry_one", goalId: goal.id, specHash: goal.specHash,
      retryOfRunId: "actual_parent", ownerWorkspaceId: projectScope("proj_a"),
      workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", agentIds: [],
    } as WorkflowRun;
    const target = { ...source, id: "retry_two", retryOfRunId: source.id } as WorkflowRun;
    await expect(new PaseoExecutor({ paseo: paseo as never, command }).retryImplementation(
      workspaceA, goal, source, target, "retry", [source, { ...source, id: "invented_parent" }],
    )).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
  });
  it("checks old live sessions through consecutive retries and resumes after the host stops one", async () => {
    const paseo = fakePaseo();
    const goal = { ...goalA, specHash: "spec_current", workspaceId: projectScope("proj_a") } as GoalRecord;
    const root = {
      ...makeRun(), id: "root_run", goalId: goal.id, attempt: 1, status: "failed",
      specHash: goal.specHash, ownerWorkspaceId: projectScope("proj_a"),
      workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", agentIds: ["legacy_live"],
    } as WorkflowRun;
    const firstRetry = {
      ...root, id: "retry_one", attempt: 2, retryOfRunId: root.id, agentIds: [],
    } as WorkflowRun;
    const secondRetry = {
      ...root, id: "retry_two", attempt: 3, retryOfRunId: firstRetry.id, agentIds: [],
    } as WorkflowRun;
    const thirdRetry = {
      ...root, id: "retry_three", attempt: 4, retryOfRunId: secondRetry.id, agentIds: [],
    } as WorkflowRun;
    const legacyAgent = { id: "legacy_live", refresh: vi.fn(async () => ({ agent: { status: "running" } })) };
    (paseo.agents.ref as ReturnType<typeof vi.fn>).mockImplementation((id: string) => legacyAgent);
    paseo.workspaces.list.mockResolvedValue({ entries: [{
      id: "ws1", workspaceDirectory: "/repo-a/.worktrees/goal_1",
      metadata: { goalId: goal.id, runId: root.id, ownerWorkspaceId: projectScope("proj_a"), specHash: goal.specHash },
    }] } as never);
    const executor = new PaseoExecutor({ paseo: paseo as never, command });

    await expect(executor.retryImplementation(workspaceA, goal, root, firstRetry, "retry", [root]))
      .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    await expect(executor.retryImplementation(workspaceA, goal, firstRetry, secondRetry, "retry", [firstRetry, root]))
      .rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();

    legacyAgent.refresh.mockResolvedValue({ agent: { status: "idle" } });
    await expect(executor.retryImplementation(
      workspaceA, goal, secondRetry, thirdRetry, "retry", [secondRetry, firstRetry, root],
    )).resolves.toMatchObject({ status: "idle" });
    expect(paseo.workspace.agents.create).toHaveBeenCalledOnce();
  });
  it("blocks an unknown pending launch instead of treating an old handle as its identity", async () => {
    const paseo = fakePaseo();
    const goal = { ...goalA, specHash: "spec_current" } as GoalRecord;
    const source = {
      ...makeRun(), specHash: goal.specHash, ownerWorkspaceId: projectScope("proj_a"),
      workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", agentIds: [],
    } as WorkflowRun;
    const target = { ...source, id: "retry_target", retryOfRunId: source.id, agentIds: [] } as WorkflowRun;
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async () => ({
        schemaVersion: 1 as const, runId: source.id, goalId: goal.id, ownerWorkspaceId: source.ownerWorkspaceId,
        executionWorkspaceId: source.workspaceId, worktreePath: source.worktreePath,
        implementationAgentId: "stale_slot_agent", pendingAgentLaunch: "implementation" as const,
        pendingAgentLaunchReason: "stop network unavailable", stage: "implementing" as const, updatedAt: "now",
      })),
    };
    await expect(new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).retryImplementation(
      workspaceA, goal, source, target, "retry",
    )).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    expect(paseo.agents.ref).not.toHaveBeenCalled();
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
  });
  it("clears a known pending launch only after its matching session is confirmed stopped", async () => {
    const paseo = fakePaseo();
    const goal = { ...goalA, specHash: "spec_current" } as GoalRecord;
    const source = {
      ...makeRun(), specHash: goal.specHash, ownerWorkspaceId: projectScope("proj_a"),
      workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", agentIds: [],
    } as WorkflowRun;
    const target = { ...source, id: "retry_target", retryOfRunId: source.id, agentIds: [] } as WorkflowRun;
    const identifiedAgent = { id: "identified_agent", refresh: vi.fn(async () => ({ agent: { status: "idle" } })) };
    (paseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValue(identifiedAgent);
    const checkpoint = {
      record: vi.fn(async () => {}),
      get: vi.fn(async () => ({
        schemaVersion: 1 as const, runId: source.id, goalId: goal.id, ownerWorkspaceId: source.ownerWorkspaceId,
        executionWorkspaceId: source.workspaceId, worktreePath: source.worktreePath,
        implementationAgentId: identifiedAgent.id, pendingAgentLaunch: "implementation" as const,
        pendingAgentLaunchReason: `agent:${identifiedAgent.id}; stop network unavailable`,
        stage: "implementing" as const, updatedAt: "now",
      })),
    };
    await expect(new PaseoExecutor({ paseo: paseo as never, command, checkpoint }).retryImplementation(
      workspaceA, goal, source, target, "retry",
    )).resolves.toMatchObject({ status: "idle" });
    expect(checkpoint.record).toHaveBeenCalledWith(source, expect.objectContaining({
      pendingAgentLaunch: null, pendingAgentLaunchReason: null,
    }));
    expect(paseo.workspace.agents.create).toHaveBeenCalledOnce();
  });
  it.each(["ownerWorkspaceId", "specHash"] as const)("blocks a source worktree with conflicting %s metadata", async field => {
    const paseo = fakePaseo();
    const goal = { ...goalA, specHash: "spec_current", workspaceId: projectScope("proj_a") } as GoalRecord;
    const source = {
      ...makeRun(), goalId: goal.id, specHash: goal.specHash, ownerWorkspaceId: projectScope("proj_a"),
      workspaceId: "ws1", worktreePath: "/repo-a/.worktrees/goal_1", agentIds: [],
    } as WorkflowRun;
    const target = { ...source, id: "retry_target", agentIds: [] } as WorkflowRun;
    paseo.workspaces.list.mockResolvedValue({ entries: [{
      id: "ws1", workspaceDirectory: "/repo-a/.worktrees/goal_1",
      metadata: {
        goalId: goal.id, runId: source.id, ownerWorkspaceId: projectScope("proj_a"), specHash: goal.specHash,
        [field]: field === "ownerWorkspaceId" ? projectScope("proj_b") : "foreign_spec",
      },
    }] } as never);
    await expect(new PaseoExecutor({ paseo: paseo as never, command }).retryImplementation(
      workspaceA, goal, source, target, "retry",
    )).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    expect(paseo.workspace.agents.create).not.toHaveBeenCalled();
  });
});
