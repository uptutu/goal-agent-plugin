import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type GoalRecord, type WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import { evaluateMerge } from "../security/policy";
import { StateStore } from "../state/store";
import { WorkflowPipeline } from "./pipeline";

const SCOPE_A = projectScope("proj_a");

vi.mock("../security/policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../security/policy")>();
  return { ...actual, evaluateMerge: vi.fn(actual.evaluateMerge) };
});

let store: StateStore;
const now = () => "2026-12-01T01:00:00.000Z";
beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "pipeline-")));
  vi.clearAllMocks();
});

const workspaceA: ProjectConfig = ProjectConfigSchema.parse({
  schemaVersion: 3, scope: SCOPE_A, projectId: "paseo_a", repoPath: "/repo-a", baseBranch: "main",
  automationMode: "propose", boundAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T00:00:00.000Z",
});

async function seed(status = "approved"): Promise<GoalRecord> {
  const goal = GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_1", workspaceId: SCOPE_A, kind: "product", status, rawInput: "x", specRevision: 1, createdAt: now() });
  await store.write("goals", goal.id, goal);
  return goal;
}

function fixtures() {
  const evidence = [{ schemaVersion: 1 as const, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review" as const, label: "review", status: "passed" as const, required: true, observedSha: "a".repeat(40), createdAt: now(), summary: "PASS" }];
  const executor = { startRun: vi.fn().mockImplementation(async (workspace: ProjectConfig, _goal: unknown, run: WorkflowRun) => { run.ownerWorkspaceId = workspace.scope; run.worktreePath = "/tmp/worktree"; run.baseSha = "a".repeat(40); return { status: "idle", workspaceId: "ws", agentId: "agent", lastMessage: "done" }; }) };
  const verifier = { verify: vi.fn().mockResolvedValue(evidence) };
  const git = { changedPaths: vi.fn().mockResolvedValue(["src/export.ts"]), prepareBranch: vi.fn().mockResolvedValue({ branch: "goal/goal_1", headSha: "a".repeat(40) }), push: vi.fn().mockResolvedValue({ headSha: "a".repeat(40) }), remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
  const github = { createPr: vi.fn().mockResolvedValue({ number: 1, url: "https://example.test/pull/1", headSha: "a".repeat(40) }), waitForChecks: vi.fn().mockResolvedValue({ passed: true, checks: [] }), merge: vi.fn().mockResolvedValue({ mergedSha: "b".repeat(40), mergedAt: now() }) };
  return { evidence, executor, verifier, git, github };
}

function pipeline(f: ReturnType<typeof fixtures>, reviewer?: () => Promise<string>) {
  return new WorkflowPipeline({ store, executor: f.executor as never, verifier: f.verifier as never, git: f.git as never, github: f.github as never, now, reviewer });
}

describe("WorkflowPipeline workspace binding", () => {
  it("binds new runs to the owning workspace", async () => {
    const f = fixtures();
    const goal = await seed();
    const result = await pipeline(f).run(workspaceA, goal);
    expect(f.executor.startRun).toHaveBeenCalledWith(workspaceA, expect.objectContaining({ id: goal.id }), expect.anything());
    const stored = await store.read<WorkflowRun>("runs", result.runId);
    expect(stored?.ownerWorkspaceId).toBe(SCOPE_A);
  });
  it("keeps verification and merge gates bound to the same config", async () => {
    const f = fixtures();
    const goal = await seed();
    const result = await pipeline(f, async () => "PASS").run(workspaceA, goal);
    expect(evaluateMerge).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceA }));
    expect(f.github.createPr).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceA }));
    expect(f.github.waitForChecks).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceA }));
    expect(result.status).toBe("awaiting-human");
  });
});

describe("WorkflowPipeline gates", () => {
  it("does not create a PR when required evidence fails", async () => {
    const f = fixtures();
    f.verifier.verify.mockResolvedValue([{ ...f.evidence[0], status: "not_run" }]);
    const goal = await seed();
    const result = await pipeline(f).run(workspaceA, goal);
    expect(result.status).toBe("verification-failed");
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("blocks stale remote heads after review", async () => {
    const f = fixtures();
    f.git.push.mockResolvedValue({ headSha: "b".repeat(40) });
    const goal = await seed();
    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow(/head changed/i);
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("blocks on permission and never creates a PR", async () => {
    const f = fixtures();
    f.executor.startRun.mockResolvedValue({ status: "permission", workspaceId: "ws", agentId: "agent", pendingPermissions: [] });
    const goal = await seed();
    const result = await pipeline(f).run(workspaceA, goal);
    expect(result.status).toBe("permission");
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
});
