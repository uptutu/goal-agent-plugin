import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AcceptanceCriterionSchema, GoalRecordSchema, WorkflowRunSchema, type AcceptanceCriterion, type Effect, type GoalRecord, type WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import { evaluateMerge } from "../security/policy";
import { StateStore } from "../state/store";
import { WorkflowPipeline } from "./pipeline";
import { DomainError } from "../errors";

const SCOPE_A = projectScope("proj_a");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const behavioralCheck = AcceptanceCriterionSchema.parse({
  id: "regression", description: "The regression is fixed", kind: "red", command: ["npm", "test"],
  baselineExpectedExitCode: 1, baselineExpectedOutput: "Regression assertion failed",
});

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

/** A Project whose veto window is over, so the delivery reaches the CI gate. */
const workspaceOpen: ProjectConfig = ProjectConfigSchema.parse({ ...workspaceA, vetoWindowMinutes: 0, automationMode: "auto-low-risk" });

async function seed(status = "approved", acceptance: AcceptanceCriterion[] = [], kind: GoalRecord["kind"] = "product"): Promise<GoalRecord> {
  const goal = GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_1", workspaceId: SCOPE_A, kind, status, rawInput: "x", specRevision: 1, createdAt: now(), acceptance });
  await store.write("goals", goal.id, goal);
  return goal;
}

function fixtures() {
  const evidence = [{ schemaVersion: 1 as const, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review" as const, label: "review", status: "passed" as const, required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" }];
  const executor = { startRun: vi.fn().mockImplementation(async (workspace: ProjectConfig, _goal: unknown, run: WorkflowRun) => { run.ownerWorkspaceId = workspace.scope; run.worktreePath = "/tmp/worktree"; run.baseSha = HEAD; return { status: "idle", workspaceId: "ws", agentId: "agent", lastMessage: "done" }; }) };
  const verifier = { verify: vi.fn().mockResolvedValue(evidence) };
  const git = {
    headSha: vi.fn().mockResolvedValue(HEAD),
    hasTrackedChanges: vi.fn().mockResolvedValue(false),
    changedPaths: vi.fn().mockResolvedValue(["src/export.ts"]),
    diffPaths: vi.fn().mockResolvedValue(["src/export.ts"]),
    prepareBranch: vi.fn().mockResolvedValue({ branch: "goal/goal_1", headSha: HEAD, changedPaths: ["src/export.ts"] }),
    push: vi.fn().mockResolvedValue({ headSha: HEAD }),
    remoteHead: vi.fn().mockResolvedValue(HEAD),
  };
  const github = { createPr: vi.fn().mockResolvedValue({ number: 1, url: "https://example.test/pull/1", headSha: HEAD }), waitForChecks: vi.fn().mockResolvedValue({ outcome: "passed", passed: true, checks: [] }), merge: vi.fn().mockResolvedValue({ mergedSha: "b".repeat(40), mergedAt: now() }) };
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
    expect(result.status).toBe("awaiting-human");
  });
});

describe("WorkflowPipeline gates", () => {
  it("blocks a Goal whose project workflow is not ready instead of retrying forever", async () => {
    const f = fixtures();
    f.executor.startRun.mockRejectedValue(new DomainError("WORKFLOW_NOT_READY", "Initialize the project workflow before implementation: AGENTS.md."));
    const goal = await seed();
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "blocked" });
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "blocked", blockedReason: expect.stringContaining("AGENTS.md") });
    expect(f.verifier.verify).not.toHaveBeenCalled();
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
  it("blocks a legacy PR whose reviewed baseline is unknown", async () => {
    const f = fixtures();
    const goal = await seed("pr-open");
    await store.write("runs", "run_1", { id: "run_1", goalId: goal.id, attempt: 1, headSha: HEAD, worktreePath: "/tmp/worktree" });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "blocked" });
    expect(f.git.diffPaths).not.toHaveBeenCalled();
    expect(f.github.merge).not.toHaveBeenCalled();
  });
  it.each(["missing", "stale", "different-criterion"])("blocks a resumed delivery with %s criterion evidence", async mode => {
    const f = fixtures();
    const required = AcceptanceCriterionSchema.parse({ id: "unit", description: "Unit tests pass", kind: "objective_gate" });
    const goal = await seed("pr-open", [required]);
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: goal.id, attempt: 1, status: "pr-open", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", f.evidence[0]);
    if (mode !== "missing") await store.write("evidence", "unit", { ...f.evidence[0], id: "unit", kind: "command", criterionId: mode === "stale" ? required.id : "previous", observedSha: mode === "stale" ? "b".repeat(40) : HEAD });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "blocked" });
    expect(f.github.merge).not.toHaveBeenCalled();
    expect(f.github.createPr).not.toHaveBeenCalled();
  });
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
  it("pushes the reviewed commit and records it on the pending push", async () => {
    const f = fixtures();
    const writes = vi.spyOn(store, "write");
    const goal = await seed();
    await pipeline(f, async () => "PASS").run(workspaceA, goal);
    expect(f.git.push).toHaveBeenCalledWith(expect.objectContaining({ sha: HEAD }));
    const pending = writes.mock.calls.find(([collection, id, value]) => collection === "effects" && id === "goal_1-push" && (value as Effect).status === "pending");
    expect(pending?.[2]).toMatchObject({ branch: "goal/goal_1", sha: HEAD });
  });
});

describe("WorkflowPipeline RSI behavioral evidence", () => {
  it("uses the recorded baseline and prepared candidate and rejects flat Red evidence", async () => {
    const f = fixtures();
    const goal = await seed("approved", [behavioralCheck], "rsi");
    f.executor.startRun.mockImplementationOnce(async (_workspace, _goal, run: WorkflowRun) => {
      Object.assign(run, { baseSha: BASE, worktreePath: "/tmp/worktree" });
      return { status: "idle" };
    });
    f.verifier.verify.mockImplementationOnce(async ({ run }: { run: WorkflowRun }) =>
      [{ ...f.evidence[0], runId: run.id, kind: "red", criterionId: behavioralCheck.id, command: behavioralCheck.command, exitCode: 0 }]);
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "verification-failed" });
    expect(f.verifier.verify).toHaveBeenCalledWith(expect.objectContaining({
      goalKind: "rsi", criteria: [behavioralCheck], run: expect.objectContaining({ baseSha: BASE, headSha: HEAD }),
    }));
    expect(f.git.push).not.toHaveBeenCalled();
  });

  it("fails a required RSI Red check when execution did not record a baseline", async () => {
    const f = fixtures();
    const goal = await seed("approved", [behavioralCheck], "rsi");
    f.executor.startRun.mockImplementationOnce(async (_workspace, _goal, run: WorkflowRun) => {
      run.worktreePath = "/tmp/worktree";
      return { status: "idle" };
    });
    expect(await pipeline(f).run(workspaceA, goal)).toMatchObject({ status: "verification-failed" });
    expect(f.git.prepareBranch).not.toHaveBeenCalled();
    expect(f.verifier.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["flat", undefined],
    ["different baseline", { sha: "c".repeat(40), exitCode: 1, matchedOutput: behavioralCheck.baselineExpectedOutput }],
  ])("blocks a resumed RSI PR with %s evidence", async (_mode, baselineProof) => {
    const f = fixtures();
    const goal = await seed("pr-open", [behavioralCheck], "rsi");
    await store.write("runs", "run_1", { id: "run_1", goalId: goal.id, attempt: 1, baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree" });
    await store.write("evidence", "e1", { ...f.evidence[0], kind: "red", criterionId: behavioralCheck.id, command: behavioralCheck.command, exitCode: 0, baselineProof });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "blocked" });
    expect(f.github.merge).not.toHaveBeenCalled();
  });

  it("keeps recorded proof usable when delivery resumes for the same commits", async () => {
    const f = fixtures();
    const goal = await seed("pr-open", [behavioralCheck], "rsi");
    await store.write("runs", "run_1", { id: "run_1", goalId: goal.id, attempt: 1, baseSha: BASE, headSha: HEAD, worktreePath: "/tmp/worktree" });
    await store.write("evidence", "e1", f.evidence[0]);
    await store.write("evidence", "red", {
      ...f.evidence[0], id: "red", kind: "red", criterionId: behavioralCheck.id, command: behavioralCheck.command, exitCode: 0,
      baselineProof: { sha: BASE, exitCode: behavioralCheck.baselineExpectedExitCode, matchedOutput: behavioralCheck.baselineExpectedOutput },
    });
    await store.write("effects", `${goal.id}-pr`, { status: "confirmed", prNumber: 1 });
    expect(await pipeline(f).resumePr(workspaceOpen, goal)).toMatchObject({ status: "awaiting-human" });
    expect(evaluateMerge).toHaveBeenCalled();
  });
});

describe("WorkflowPipeline independent review", () => {
  const optionalReview: AcceptanceCriterion[] = [AcceptanceCriterionSchema.parse({ id: "opt", description: "Optional independent review", kind: "independent_review", required: false })];

  function withReviewer(f: ReturnType<typeof fixtures>) {
    f.verifier.verify.mockImplementation(async (input: { reviewer?: (input: { run: WorkflowRun; cwd?: string }) => Promise<string> }) => {
      if (input.reviewer) await input.reviewer({ run: { id: "run_1" } as WorkflowRun, cwd: "/tmp/worktree" });
      return f.evidence;
    });
  }

  it("needs the overall verdict before the delivery continues", async () => {
    const f = fixtures();
    withReviewer(f);
    const reviewer = vi.fn(async () => "FAIL\n{\"criteria\":[{\"id\":\"opt\",\"status\":\"failed\",\"evidence\":\"the change is wrong\"}]}");
    const goal = await seed("approved", optionalReview);
    const result = await pipeline(f, reviewer).run(workspaceA, goal);
    expect(result.status).toBe("review-failed");
    expect(f.git.push).not.toHaveBeenCalled();
    expect(reviewer).toHaveBeenCalledTimes(1);
  });

  it("records one review result per criterion and asks the reviewer once", async () => {
    const f = fixtures();
    withReviewer(f);
    const reviewer = vi.fn(async () => "PASS\n{\"criteria\":[{\"id\":\"opt\",\"status\":\"passed\",\"evidence\":\"the change is fine\"}]}");
    const goal = await seed("approved", optionalReview);
    await pipeline(f, reviewer).run(workspaceA, goal);
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(f.git.push).toHaveBeenCalledTimes(1);
  });
});

describe("WorkflowPipeline CI and veto window", () => {
  it("keeps a queued pull request retryable", async () => {
    const f = fixtures();
    f.github.waitForChecks.mockResolvedValue({ outcome: "pending", passed: false, checks: [{ name: "CI", status: "PENDING" }] });
    const goal = await seed();
    const result = await pipeline(f, async () => "PASS").run(workspaceOpen, goal);
    expect(result.status).toBe("checks-pending");
    expect(f.github.merge).not.toHaveBeenCalled();
    expect(f.github.waitForChecks).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceOpen }));
    const stored = await store.read<GoalRecord>("goals", goal.id);
    expect(stored?.status).toBe("pr-open");
    const run = await store.read<WorkflowRun>("runs", result.runId);
    expect(run?.status).toBe("pr-open");
  });

  it("fails the goal when a check really failed", async () => {
    const f = fixtures();
    f.github.waitForChecks.mockResolvedValue({ outcome: "failed", passed: false, checks: [{ name: "CI", status: "FAILURE" }] });
    const goal = await seed();
    const result = await pipeline(f, async () => "PASS").run(workspaceOpen, goal);
    expect(result.status).toBe("checks-failed");
    expect(f.github.merge).not.toHaveBeenCalled();
    const stored = await store.read<GoalRecord>("goals", goal.id);
    expect(stored?.status).toBe("failed");
  });

  it("restores the full veto window for a record without a deadline", async () => {
    const f = fixtures();
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "pr-open", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review", label: "review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: HEAD });
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "confirmed", prNumber: 7, sha: HEAD });
    const goal = await seed("pr-open");
    const result = await pipeline(f, async () => "PASS").resumePr(workspaceA, goal);
    expect(result.status).toBe("awaiting-human");
    expect(f.github.merge).not.toHaveBeenCalled();
    const stored = await store.read<GoalRecord>("goals", goal.id);
    expect(stored?.mergeReadyAt).toBe(new Date(Date.parse(now()) + workspaceA.vetoWindowMinutes * 60_000).toISOString());
  });

  it("judges the risk of a resumed pull request on the committed change", async () => {
    const f = fixtures();
    f.git.diffPaths.mockResolvedValue(["src/export.ts"]);
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "pr-open", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review", label: "review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: HEAD });
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "confirmed", prNumber: 7, sha: HEAD });
    const goal = await seed("pr-open");
    await pipeline(f, async () => "PASS").resumePr(workspaceOpen, goal);
    expect(f.git.diffPaths).toHaveBeenCalledWith(HEAD, HEAD, "/tmp/worktree");
    expect(f.git.changedPaths).not.toHaveBeenCalled();
    expect(evaluateMerge).toHaveBeenCalledWith(expect.objectContaining({ changedPaths: ["src/export.ts"], reviewedSha: HEAD }));
  });
});

describe("WorkflowPipeline pull request delivery", () => {
  it("records the branch and the reviewed commit on the pending pull request", async () => {
    const f = fixtures();
    const writes = vi.spyOn(store, "write");
    const goal = await seed();
    await pipeline(f, async () => "PASS").run(workspaceA, goal);
    const pending = writes.mock.calls.find(([collection, id, value]) => collection === "effects" && id === "goal_1-pr" && (value as Effect).status === "pending");
    expect(pending?.[2]).toMatchObject({ branch: "goal/goal_1", sha: HEAD });
    const confirmed = writes.mock.calls.find(([collection, id, value]) => collection === "effects" && id === "goal_1-pr" && (value as Effect).status === "confirmed");
    expect(confirmed?.[2]).toMatchObject({ branch: "goal/goal_1", sha: HEAD, prNumber: 1 });
  });

  it("opens no pull request when the remote branch does not carry the reviewed commit", async () => {
    const f = fixtures();
    f.git.remoteHead.mockResolvedValue("c".repeat(40));
    const goal = await seed();
    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow(/does not carry the reviewed commit/i);
    expect(f.github.createPr).not.toHaveBeenCalled();
  });

  it("records no pull request that carries another commit", async () => {
    const f = fixtures();
    f.github.createPr.mockResolvedValue({ number: 1, url: "https://example.test/pull/1", headSha: "c".repeat(40) });
    const goal = await seed();
    await expect(pipeline(f, async () => "PASS").run(workspaceA, goal)).rejects.toThrow(/does not carry the reviewed commit/i);
    expect(await store.read<Effect>("effects", "goal_1-pr")).toMatchObject({ status: "pending" });
  });

  it("retries a pull request that was never opened instead of leaving it pending", async () => {
    const f = fixtures();
    const run = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "reviewing", baseSha: HEAD, headSha: HEAD, worktreePath: "/tmp/worktree", agentIds: [], startedAt: now(), currentStep: "checks" });
    await store.write("runs", run.id, run);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "goal_1", runId: "run_1", kind: "review", label: "review", status: "passed", required: true, observedSha: HEAD, createdAt: now(), summary: "PASS" });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: HEAD });
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "pending", branch: "goal/goal_1", sha: HEAD });
    const goal = await seed("reviewing");
    await pipeline(f, async () => "PASS").resumePr(workspaceA, goal);
    expect(f.github.createPr).toHaveBeenCalledTimes(1);
    expect(await store.read<Effect>("effects", "goal_1-pr")).toMatchObject({ status: "confirmed", prNumber: 1, sha: HEAD, branch: "goal/goal_1" });
  });
});
