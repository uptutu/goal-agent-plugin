import { describe, expect, it, vi } from "vitest";
import { PaseoExecutor } from "./paseo";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";

const command = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut: false, durationMs: 1 });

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
    workspaces: { create: vi.fn().mockResolvedValue(workspace), archive: vi.fn() },
    agents: { create: vi.fn() },
    providers: { waitForReady: vi.fn().mockResolvedValue({ entries: [{ provider: "custom", label: "Custom", status: "ready", enabled: true, models: [{ id: "model/with/slash", label: "Model", isSelectable: true }] }] }) },
    config: { get: vi.fn().mockResolvedValue({ config: { agentProfiles: [] } }) },
    workspace,
  };
}

describe("PaseoExecutor", () => {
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
    expect(command).toHaveBeenCalledWith(["git", "rev-parse", "develop"], { cwd: "/repo-b" });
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
});
