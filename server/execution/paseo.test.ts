import { describe, expect, it, vi } from "vitest";
import { PaseoExecutor } from "./paseo";
import type { GoalRecord, ProjectConfig, WorkflowRun } from "../../shared/model";

const command = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut: false, durationMs: 1 });

const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "propose", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };
const goal = { id: "goal_1", spec: { title: "Export" }, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] } } as unknown as GoalRecord;
const run = { id: "r1", goalId: goal.id, attempt: 1, agentIds: [] } as unknown as WorkflowRun;

function fakePaseo(status = "idle") {
  const wait = vi.fn().mockResolvedValueOnce({ status: "idle", final: null, error: null, lastMessage: JSON.stringify({ steps: [{ id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" }] }) }).mockResolvedValue({ status, final: null, error: null, lastMessage: "done" });
  const workspace = { id: "ws1", directory: "/repo/.worktrees/goal_1", agents: { create: vi.fn().mockResolvedValue({ id: "agent1", waitForFinish: wait, refresh: vi.fn().mockResolvedValue({ agent: { status: "idle" } }), lastUsage: null }) } };
  return { workspaces: { create: vi.fn().mockResolvedValue(workspace), archive: vi.fn() }, agents: { create: vi.fn() }, workspace };
}

describe("PaseoExecutor", () => {
  it("creates an isolated branch and waits for completion", async () => {
    const paseo = fakePaseo();
    const result = await new PaseoExecutor({ paseo: paseo as never, command }).startRun(project, goal, run);
    expect(paseo.workspaces.create).toHaveBeenCalledWith(expect.objectContaining({ source: expect.objectContaining({ kind: "worktree", branchName: "goal/goal_1", baseBranch: "main" }) }));
    expect(result.status).toBe("idle");
  });
  it("stops and notifies on permission without answering it", async () => {
    const paseo = fakePaseo("permission");
    const notifier = vi.fn();
    const result = await new PaseoExecutor({ paseo: paseo as never, notifier, command }).startRun(project, goal, run);
    expect(result.status).toBe("permission");
    expect(notifier).toHaveBeenCalled();
    expect(paseo.agents.create).not.toHaveBeenCalled();
  });
  it("does not treat timeout as completion", async () => {
    const result = await new PaseoExecutor({ paseo: fakePaseo("timeout") as never, command }).startRun(project, goal, run);
    expect(result.status).toBe("timeout");
  });
});
