import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import { ProjectConfigSchema, projectScope } from "../../shared/project";
import { GitDelivery } from "../delivery";
import { WorkflowPipeline } from "../execution/pipeline";
import { GoalService } from "../goals/service";
import { GoalRecoveryService } from "../goals/recovery";
import { runCommand } from "../security/command";
import { StateStore } from "../state/store";
import { Verifier } from "../verification/verifier";
import { ensureWorkflowBranches } from "./workflow-branches";
import { inspectProjectWorkflow, PROJECT_WORKFLOW_FILES, requireWorkflowReady, workflowBootstrapSpec } from "./workflow";
import {
  appendWorkflowBranchReceipt, beginWorkflowBranchReview, completeWorkflowBranchInitialization,
  readWorkflowBranchReview, WORKFLOW_BRANCH_REVIEW_COLLECTION, workflowBranchReceipt,
} from "./workflow-branch-review";
import { workspaceStateKey } from "../workspaces/key";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "branch-review-"));
  roots.push(root);
  const repo = join(root, "repo");
  await mkdir(join(repo, "docs"), { recursive: true });
  async function git(...args: string[]) {
    const result = await runCommand(["git", ...args], { cwd: repo, exactStdout: true });
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  }
  await git("init", "-b", "main");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
  const routing = "main stable, dev development, goal/<id> isolated; delivery baseline main.\n";
  await writeFile(join(repo, PROJECT_WORKFLOW_FILES[0]), routing);
  await writeFile(join(repo, "LESSONS.md"), "Existing watermark\n");
  await writeFile(join(repo, "docs/code-standards.md"), "Existing standards\n");
  await writeFile(join(repo, "CLAUDE.md"), `@${PROJECT_WORKFLOW_FILES[0]}\n`);
  await git("add", ".");
  await git("commit", "-m", "Existing workflow");
  const baseSha = await git("rev-parse", "HEAD");
  expect((await runCommand(["git", "init", "--bare", join(root, "remote.git")], { cwd: root })).exitCode).toBe(0);
  await git("remote", "add", "origin", join(root, "remote.git"));
  const workspace = ProjectConfigSchema.parse({
    schemaVersion: 3, scope: projectScope("branch-review"), projectId: "branch-review", repoPath: repo,
    baseBranch: "main", automationMode: "propose",
    boundAt: "2026-12-04T00:00:00.000Z", lastSeenAt: "2026-12-04T00:00:00.000Z",
  });
  const store = new StateStore(join(root, "state"));
  const service = new GoalService({ store });
  const created = await service.create({ workspaceId: workspace.scope, workflowBootstrap: true, rawInput: "Initialize missing dev" });
  await service.propose(created.id, workflowBootstrapSpec());
  const goal = await service.confirm(created.id, workflowBootstrapSpec());
  const worktree = join(root, "execution");
  const executor = {
    startRun: async (_workspace: unknown, _goal: GoalRecord, run: WorkflowRun) => {
      run.baseSha = baseSha;
      run.baseBranch = workspace.baseBranch;
      await store.write("runs", run.id, run);
      await beginWorkflowBranchReview({ store, workspace, goal, run });
      await ensureWorkflowBranches(repo, workspace.baseBranch);
      await completeWorkflowBranchInitialization({ store, workspace, goal, run });
      await git("worktree", "add", "--detach", worktree, baseSha);
      run.baseSha = baseSha;
      run.worktreePath = worktree;
      return { status: "idle", workspaceId: "execution", agentId: "writer", lastMessage: "No files missing" };
    },
  };
  const reviewer = vi.fn(async (_input: { goal: GoalRecord; run: WorkflowRun; cwd: string }) => `BLOCKED\n${JSON.stringify({ criteria: [{
    id: "workflow-bootstrap-review", status: "blocked", evidence: "Independent review invoked",
  }] })}`);
  const github = {
    createPr: vi.fn(), waitForChecks: vi.fn(), merge: vi.fn(),
  };
  const delivery = new GitDelivery({ cwd: repo });
  const pipeline = new WorkflowPipeline({
    store, executor: executor as never, verifier: new Verifier(), git: delivery, github: github as never, reviewer,
  });
  return { root, repo, git, baseSha, workspace, store, goal, worktree, executor, reviewer, github, delivery, pipeline, routing };
}

function initializationRun(current: Awaited<ReturnType<typeof fixture>>, id = "initializer"): WorkflowRun {
  return {
    schemaVersion: 1, id, goalId: current.goal.id, attempt: 1, status: "running",
    specHash: current.goal.specHash, ownerWorkspaceId: current.workspace.scope,
    baseSha: current.baseSha, baseBranch: current.workspace.baseBranch,
    startedAt: "2026-12-04T00:00:00.000Z", agentIds: [], plan: [], currentStep: "planning",
  };
}

function passReview(current: Awaited<ReturnType<typeof fixture>>) {
  current.reviewer.mockImplementation(async ({ run }) => {
    const record = await readWorkflowBranchReview(current.store, current.workspace.scope);
    const content = await readFile(join(current.worktree, PROJECT_WORKFLOW_FILES[0]), "utf8");
    expect(content).toBe(`${current.routing}${workflowBranchReceipt(record!)}`);
    expect(run.headSha).not.toBe(current.baseSha);
    expect(await inspectProjectWorkflow(current.repo, { store: current.store, scope: current.workspace.scope }))
      .toMatchObject({ status: "incomplete", pendingBranchReview: true });
    await expect(requireWorkflowReady(current.workspace, { workflowBootstrap: false } as GoalRecord, current.store))
      .rejects.toMatchObject({ code: "WORKFLOW_NOT_READY" });
    return `PASS\n${JSON.stringify({ criteria: [{
      id: "workflow-bootstrap-review", status: "passed", evidence: `Inspected the receipt committed at ${run.headSha} and actual refs`,
    }] })}`;
  });
  current.github.createPr.mockImplementation(async ({ headSha }: { headSha: string }) => ({ number: 1, headSha }));
}

it.each(["FAIL", "BLOCKED"] as const)("reviews refs-only bootstrap and keeps the gate blocked after %s", async verdict => {
  const current = await fixture();
  current.reviewer.mockResolvedValue(`${verdict}\n${JSON.stringify({ criteria: [{
    id: "workflow-bootstrap-review", status: verdict === "FAIL" ? "failed" : "blocked", evidence: "Receipt review did not pass",
  }] })}`);
  expect(await inspectProjectWorkflow(current.repo)).toMatchObject({ missingPaths: [], missingBranches: ["dev"] });
  const result = await current.pipeline.run(current.workspace, current.goal);
  expect(current.reviewer, `pipeline=${result.status}`).toHaveBeenCalledOnce();
  expect(result.status).toBe("verification-failed");
  expect(current.github.createPr).not.toHaveBeenCalled();
  expect(await readFile(join(current.repo, PROJECT_WORKFLOW_FILES[0]), "utf8")).toBe(current.routing);
  expect(await readWorkflowBranchReview(current.store, current.workspace.scope)).toMatchObject({ status: "pending-review", refsInitialized: true });
  expect(await inspectProjectWorkflow(current.repo, { store: current.store, scope: current.workspace.scope }))
    .toMatchObject({ status: "incomplete", missingPaths: [], missingBranches: [], pendingBranchReview: true });
  await expect(requireWorkflowReady(current.workspace, { workflowBootstrap: false } as GoalRecord, current.store))
    .rejects.toMatchObject({ code: "WORKFLOW_NOT_READY" });
});

it("commits, independently reviews and delivers the receipt before releasing the ordinary Goal gate", async () => {
  const current = await fixture();
  passReview(current);
  const result = await current.pipeline.run(current.workspace, current.goal);
  expect(result.status).toBe("awaiting-human");
  expect(current.reviewer).toHaveBeenCalledOnce();
  const record = await readWorkflowBranchReview(current.store, current.workspace.scope);
  expect(record).toMatchObject({
    status: "reviewed", ownerRunId: result.runId,
    before: [{ name: "main", sha: current.baseSha }, { name: "dev", sha: null }],
    after: [{ name: "main", sha: current.baseSha }, { name: "dev", sha: current.baseSha }],
    baseline: { branch: "main", sha: current.baseSha }, initialWorktreeSha: current.baseSha,
    reviewed: { runId: result.runId },
  });
  expect((await current.store.read<GoalRecord>("goals", current.goal.id))?.status).toBe("pr-open");
  expect(current.github.merge).not.toHaveBeenCalled();
  expect(await current.delivery.diffPaths(current.baseSha, record!.reviewed!.headSha, current.worktree)).toEqual([PROJECT_WORKFLOW_FILES[0]]);
  expect(await current.delivery.remoteHead(`goal/${current.goal.id}`)).toBe(record!.reviewed!.headSha);
  await expect(requireWorkflowReady(current.workspace, { workflowBootstrap: false } as GoalRecord, current.store)).resolves.toBeUndefined();
});

it("allows normal main/dev advancement after review and still rejects physically missing refs", async () => {
  const current = await fixture();
  passReview(current);
  await current.pipeline.run(current.workspace, current.goal);
  await current.git("commit", "--allow-empty", "-m", "Normal subsequent work");
  await current.git("update-ref", "refs/heads/dev", await current.git("rev-parse", "main"));
  expect(await inspectProjectWorkflow(current.repo, { store: current.store, scope: current.workspace.scope }))
    .toMatchObject({ status: "ready", missingBranches: [] });
  await expect(requireWorkflowReady(current.workspace, { workflowBootstrap: false } as GoalRecord, current.store)).resolves.toBeUndefined();
  await current.store.delete("effects", `${current.goal.id}-pr`);
  const goal = await current.store.read<GoalRecord>("goals", current.goal.id);
  expect((await current.pipeline.resumePr(current.workspace, goal!)).status).toBe("awaiting-human");
  await current.git("update-ref", "-d", "refs/heads/dev");
  await expect(requireWorkflowReady(current.workspace, { workflowBootstrap: false } as GoalRecord, current.store)).rejects.toThrow(/dev/);
});

it("persists both snapshots before refs exist and preserves the gate across a crash before completion", async () => {
  const current = await fixture();
  const run = initializationRun(current);
  const input = { ...current, run };
  const intent = await beginWorkflowBranchReview(input);
  expect(intent).toMatchObject({ status: "pending-review", before: [{ name: "main", sha: current.baseSha }, { name: "dev", sha: null }] });
  expect((await inspectProjectWorkflow(current.repo)).missingBranches).toEqual(["dev"]);
  await ensureWorkflowBranches(current.repo, current.workspace.baseBranch);
  const restarted = new StateStore(current.store.root);
  expect(await inspectProjectWorkflow(current.repo, { store: restarted, scope: current.workspace.scope }))
    .toMatchObject({ status: "incomplete", missingBranches: [], pendingBranchReview: true });
  expect(await completeWorkflowBranchInitialization({ ...input, store: restarted }))
    .toMatchObject({ id: intent!.id, status: "pending-review", refsInitialized: true });
  expect(await readWorkflowBranchReview(restarted, current.workspace.scope)).toMatchObject({ status: "pending-review" });
});

it("uses CAS to give exactly one concurrent initializer ownership without creating refs", async () => {
  const current = await fixture();
  const run = initializationRun(current);
  const other = { ...current.goal, id: "other_goal" };
  const results = await Promise.allSettled([
    beginWorkflowBranchReview({ ...current, run }),
    beginWorkflowBranchReview({ ...current, goal: other, run: { ...run, id: "other_run", goalId: other.id } }),
  ]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
  expect((await inspectProjectWorkflow(current.repo)).missingBranches).toEqual(["dev"]);
  expect(await readWorkflowBranchReview(current.store, current.workspace.scope)).toMatchObject({ status: "pending-review" });
});

it("keeps pending review when refs move during an otherwise passing independent review", async () => {
  const current = await fixture();
  passReview(current);
  const review = current.reviewer.getMockImplementation()!;
  const alternate = await current.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Competing ref");
  current.reviewer.mockImplementation(async input => {
    const output = await review(input);
    await current.git("update-ref", "refs/heads/dev", alternate);
    return output;
  });
  const result = await current.pipeline.run(current.workspace, current.goal);
  expect(result.status).toBe("blocked");
  expect(await readWorkflowBranchReview(current.store, current.workspace.scope)).toMatchObject({ status: "pending-review" });
  expect(current.github.createPr).not.toHaveBeenCalled();
  await expect(requireWorkflowReady(current.workspace, { workflowBootstrap: false } as GoalRecord, current.store)).rejects.toThrow(/pending independent review/);
});

it("does not let cancellation during review clear the pending intent", async () => {
  const current = await fixture();
  passReview(current);
  const review = current.reviewer.getMockImplementation()!;
  current.reviewer.mockImplementation(async input => {
    const output = await review(input);
    const goal = await current.store.read<GoalRecord>("goals", current.goal.id);
    await current.store.write("goals", current.goal.id, { ...goal, status: "canceled", revision: goal!.revision + 1 });
    return output;
  });
  expect((await current.pipeline.run(current.workspace, current.goal)).status).toBe("stopped");
  expect(await readWorkflowBranchReview(current.store, current.workspace.scope)).toMatchObject({ status: "pending-review" });
  expect(current.github.createPr).not.toHaveBeenCalled();
});

it("recovers the owning failed Goal with a fresh independent review and frozen delivery branch", async () => {
  const current = await fixture();
  const first = await current.pipeline.run(current.workspace, current.goal);
  expect(first.status).toBe("verification-failed");
  const pending = await readWorkflowBranchReview(current.store, current.workspace.scope);
  const unrelated = { ...current.goal, id: "new_initialization" };
  await expect(requireWorkflowReady(current.workspace, unrelated, current.store)).rejects.toThrow(new RegExp(`Recover that Goal`));
  await expect(beginWorkflowBranchReview({ ...current, goal: unrelated, run: { ...initializationRun(current), goalId: unrelated.id } }))
    .rejects.toMatchObject({ code: "WORKFLOW_NOT_READY" });
  const recovery = new GoalRecoveryService({ store: current.store });
  const requested = await recovery.request({
    workspaceId: current.workspace.scope, goalId: current.goal.id, action: "retry-verification",
    requestId: "branch_review_retry", sourceRunId: first.runId,
  });
  passReview(current);
  const result = await current.pipeline.recoverRequested({ ...current.workspace, baseBranch: "dev" }, requested);
  expect(result.status).toBe("awaiting-human");
  expect(current.reviewer).toHaveBeenCalledTimes(2);
  const target = await current.store.read<WorkflowRun>("runs", result.runId);
  expect(target).toMatchObject({ baseBranch: "main", retryOfRunId: first.runId });
  expect(current.github.createPr).toHaveBeenCalledWith(expect.objectContaining({ workspace: expect.objectContaining({ baseBranch: "main" }) }));
  expect(await readWorkflowBranchReview(current.store, current.workspace.scope))
    .toMatchObject({ id: pending!.id, ownerRunId: first.runId, status: "reviewed", reviewed: { runId: result.runId } });
  expect((await inspectProjectWorkflow(current.repo, { store: current.store, scope: current.workspace.scope })).status).toBe("ready");
});

it("resumes PR creation using the frozen delivery branch after the project binding changes", async () => {
  const current = await fixture();
  passReview(current);
  await current.pipeline.run(current.workspace, current.goal);
  await current.store.delete("effects", `${current.goal.id}-pr`);
  current.github.createPr.mockClear();
  const goal = await current.store.read<GoalRecord>("goals", current.goal.id);
  expect((await current.pipeline.resumePr({ ...current.workspace, baseBranch: "dev" }, goal!)).status).toBe("awaiting-human");
  expect(current.github.createPr).toHaveBeenCalledWith(expect.objectContaining({ workspace: expect.objectContaining({ baseBranch: "main" }) }));
});

it.each(["missing", "symlink", "overwritten", "conflicting-receipt"] as const)("blocks %s routing content without releasing the pending review", async kind => {
  const current = await fixture();
  const external = join(current.root, "external.txt");
  await writeFile(external, "External decisions\n");
  const start = current.executor.startRun;
  current.executor.startRun = async (...args) => {
    const result = await start(...args);
    const path = join(current.worktree, PROJECT_WORKFLOW_FILES[0]);
    if (kind === "missing" || kind === "symlink") await rm(path);
    if (kind === "symlink") await symlink(external, path);
    if (kind === "overwritten") await writeFile(path, "Replacement decisions\n");
    if (kind === "conflicting-receipt") {
      const record = await readWorkflowBranchReview(current.store, current.workspace.scope);
      await writeFile(path, `${current.routing}${workflowBranchReceipt(record!)}${workflowBranchReceipt(record!)}`);
    }
    return result;
  };
  expect((await current.pipeline.run(current.workspace, current.goal)).status).toBe("blocked");
  expect(current.reviewer).not.toHaveBeenCalled();
  expect(await readFile(external, "utf8")).toBe("External decisions\n");
  expect(await readWorkflowBranchReview(current.store, current.workspace.scope)).toMatchObject({ status: "pending-review" });
});

it("appends an idempotent receipt when preparation is repeated after an interruption", async () => {
  const current = await fixture();
  const start = current.executor.startRun;
  current.executor.startRun = async (...args) => {
    const result = await start(...args);
    const run = args[2];
    await appendWorkflowBranchReceipt({ ...current, run });
    const first = await readFile(join(current.worktree, PROJECT_WORKFLOW_FILES[0]), "utf8");
    await appendWorkflowBranchReceipt({ ...current, run });
    expect(await readFile(join(current.worktree, PROJECT_WORKFLOW_FILES[0]), "utf8")).toBe(first);
    return result;
  };
  expect((await current.pipeline.run(current.workspace, current.goal)).status).toBe("verification-failed");
  expect(current.reviewer).toHaveBeenCalledOnce();
});

it("does not grant receipt or ref side effects to the legacy file-only specification", async () => {
  const current = await fixture();
  const goal = { ...current.goal, spec: workflowBootstrapSpec(1) };
  const run = { ...initializationRun(current), worktreePath: current.repo };
  expect(await beginWorkflowBranchReview({ ...current, goal, run })).toBeNull();
  await appendWorkflowBranchReceipt({ ...current, goal, run });
  expect(await current.store.read(WORKFLOW_BRANCH_REVIEW_COLLECTION, workspaceStateKey(current.workspace.scope))).toBeNull();
  expect((await inspectProjectWorkflow(current.repo)).missingBranches).toEqual(["dev"]);
  expect(await readFile(join(current.repo, PROJECT_WORKFLOW_FILES[0]), "utf8")).toBe(current.routing);
});
