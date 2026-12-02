import { describe, expect, it, vi } from "vitest";
import { PaseoExecutor } from "./paseo";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import { WorkspaceConfigSchema, type WorkspaceConfig } from "../../shared/workspace";

const command = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut: false, durationMs: 1 });

const workspaceA: WorkspaceConfig = WorkspaceConfigSchema.parse({
  schemaVersion: 2, workspaceId: "wks_a", paseoProjectId: "paseo_a", repoPath: "/repo-a", baseBranch: "main",
  boundAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T00:00:00.000Z",
});
const goalA = { id: "goal_1", spec: { title: "Export" }, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] } } as unknown as GoalRecord;
const makeRun = () => ({ id: "r1", goalId: goalA.id, attempt: 1, agentIds: [] }) as unknown as WorkflowRun;

function fakePaseo(status = "idle") {
  const wait = vi.fn().mockResolvedValueOnce({ status: "idle", final: null, error: null, lastMessage: JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }) }).mockResolvedValue({ status, final: null, error: null, lastMessage: "done" });
  const workspace = { id: "ws1", directory: "/repo-a/.worktrees/goal_1", agents: { create: vi.fn().mockResolvedValue({ id: "agent1", waitForFinish: wait, refresh: vi.fn().mockResolvedValue({ agent: { status: "idle" } }), lastUsage: null }) } };
  return { workspaces: { create: vi.fn().mockResolvedValue(workspace), archive: vi.fn() }, agents: { create: vi.fn() }, workspace };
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
          ownerWorkspaceId: "wks_a",
          goalId: goalA.id,
        }),
      }),
    );
    expect(run.ownerWorkspaceId).toBe("wks_a");
    expect(result.status).toBe("idle");
  });
  it("creates the worktree from the Workspace base branch, never a global default", async () => {
    const paseo = fakePaseo();
    const workspaceB = WorkspaceConfigSchema.parse({ ...workspaceA, workspaceId: "wks_b", repoPath: "/repo-b", baseBranch: "develop" });
    const run = makeRun();
    await new PaseoExecutor({ paseo: paseo as never, command }).startRun(workspaceB, goalA, run);
    expect(command).toHaveBeenCalledWith(["git", "rev-parse", "develop"], { cwd: "/repo-b" });
    expect(paseo.workspaces.create).toHaveBeenCalledWith(
      expect.objectContaining({ source: expect.objectContaining({ kind: "worktree", cwd: "/repo-b", baseBranch: "develop", branchName: "goal/goal_1" }) }),
    );
    expect(run.ownerWorkspaceId).toBe("wks_b");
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
});
