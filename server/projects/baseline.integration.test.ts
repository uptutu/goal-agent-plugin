import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectConfigSchema, ProjectDefaultsSchema, projectScope } from "../../shared/project";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import type { PaseoApi } from "../paseo-types";
import { runCommand } from "../security/command";
import { GitDelivery, GitHubDelivery } from "../delivery";
import { reconcileGoalEffects } from "../recovery";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { GoalService } from "../goals/service";
import { PaseoExecutor } from "../execution/paseo";
import { ExecutionCheckpointService } from "../execution/checkpoint";
import { ProjectRegistry } from "./registry";
import { PaseoProjectResolver } from "./resolver";
import { buildWorkflowBootstrapInput, inspectProjectWorkflow, requireWorkflowReady, workflowBootstrapSpec } from "./workflow";
import { ensureWorkflowBranches } from "./workflow-branches";
import { requireBaseCommit } from "./base-branch";
import { readWorkflowBranchReview } from "./workflow-branch-review";

const roots: string[] = [];
const scope = projectScope("baseline");
const now = "2026-12-03T00:00:00.000Z";
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture(options: { git?: boolean; empty?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "workflow-baseline-"));
  roots.push(root);
  const repo = join(root, "repo");
  await mkdir(repo);
  async function git(...args: string[]) {
    const result = await runCommand(["git", ...args], { cwd: repo });
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  }
  if (options.git !== false) {
    await git("init", "-b", "trunk");
    if (!options.empty) {
      await writeFile(join(repo, "README.md"), "Project\n");
      await git("add", "README.md");
      await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Initial");
    }
  }
  const wait = vi.fn()
    .mockResolvedValueOnce({ status: "idle", lastMessage: JSON.stringify({ steps: [{
      id: "initialize", title: "Initialize workflow", outcome: "Workflow exists", dependsOn: [],
      acceptanceIds: ["workflow-bootstrap-review"], stopCondition: "Review fails",
    }] }) })
    .mockResolvedValue({ status: "idle", lastMessage: "initialized" });
  const agents = { create: vi.fn(async () => ({ id: "agent", waitForFinish: wait })) };
  const create = vi.fn(async (input: { source: { baseBranch: string } }) => {
    const branch = input.source.baseBranch;
    let resolved: string | undefined;
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`, branch]) {
      const result = await runCommand(["git", "rev-parse", "--verify", `${ref}^{commit}`], { cwd: repo });
      if (!result.exitCode) { resolved = ref; break; }
    }
    if (!resolved) throw new Error(`Base branch not found: ${branch}`);
    const directory = join(root, "execution");
    await git("worktree", "add", "--detach", directory, resolved);
    return { id: "execution", directory, agents };
  });
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "baseline", projectRootPath: repo, projectKind: options.git === false ? "non_git" : "git" }] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { nextCursor: null } }), create,
      ref: () => ({ id: "execution", directory: join(root, "execution"), agents }),
    },
    providers: { waitForReady: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "test", isSelectable: true }] }] }) },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
  } as unknown as PaseoApi;
  const store = new StateStore(join(root, "state"));
  const resolver = new PaseoProjectResolver({ paseo, defaultBranch: "main" });
  const registry = new ProjectRegistry({ store, resolver, defaults: ProjectDefaultsSchema.parse({ provider: "codex/test" }) });
  const service = new GoalService({ store });
  async function bootstrap(version: 1 | 2 = 2) {
    const goal = await service.create({ workspaceId: scope, workflowBootstrap: true, rawInput: buildWorkflowBootstrapInput(await inspectProjectWorkflow(repo)) });
    await service.propose(goal.id, workflowBootstrapSpec(version));
    return service.confirm(goal.id, workflowBootstrapSpec(version));
  }
  const checkpoints = new ExecutionCheckpointService({ store });
  const executor = new PaseoExecutor({
    paseo, workflowGate: (workspace, goal) => requireWorkflowReady(workspace, goal, store), workspaceFor: id => registry.get(id),
    workflowBranchStore: store,
    claimExecution: config => registry.claimExecution(config),
    checkpoint: { get: id => checkpoints.get(id), record: async (attempt, update) => { await checkpoints.record(attempt, update); } },
  });
  const run = (goal: GoalRecord): WorkflowRun => ({
    schemaVersion: 1, id: "attempt", goalId: goal.id, attempt: 1, status: "running",
    agentIds: [], plan: [], currentStep: "planning", startedAt: now, specHash: goal.specHash,
  });
  return { repo, git, store, resolver, registry, bootstrap, executor, run, create, agents, service, paseo };
}

describe("workflow bootstrap baseline", () => {
  it("retries interrupted ref initialization using its persisted tips after origin advances", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const baseline = await current.git("rev-parse", "trunk");
    await current.git("update-ref", "refs/remotes/origin/main", baseline);
    const goal = await current.bootstrap();
    const checkpoints = new ExecutionCheckpointService({ store: current.store });
    let interrupted = true;
    const executor = new PaseoExecutor({
      paseo: current.paseo, workflowBranchStore: current.store,
      claimExecution: config => current.registry.claimExecution(config),
      checkpoint: { get: id => checkpoints.get(id), record: async (run, update) => { await checkpoints.record(run, update); } },
      command: async (argv, options) => {
        if (argv[1] === "update-ref" && argv.includes("refs/heads/main") && interrupted) {
          interrupted = false;
          throw new Error("Interrupted before creating main");
        }
        return runCommand(argv, options);
      },
    });
    const source = current.run(goal);
    await expect(executor.startRun(selected.config, goal, source)).rejects.toThrow("Interrupted");
    await current.store.write("runs", source.id, { ...source, status: "failed", finishedAt: now });
    const advanced = await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit-tree", `${baseline}^{tree}`, "-p", baseline, "-m", "Remote advanced");
    await current.git("update-ref", "refs/remotes/origin/main", advanced);
    expect(await current.git("rev-parse", "trunk")).toBe(baseline);
    const retry = { ...current.run(goal), id: "retry", attempt: 2, retryOfRunId: source.id };
    await expect(executor.retryImplementation(selected.config, goal, source, retry, "Interrupted before main"))
      .resolves.toMatchObject({ status: "idle" });
    expect(await current.git("rev-parse", "refs/heads/main")).toBe(baseline);
    expect(await current.git("rev-parse", "refs/heads/dev")).toBe(baseline);
    expect(await current.git("rev-parse", "refs/remotes/origin/main")).toBe(advanced);
    expect(await readWorkflowBranchReview(current.store, scope)).toMatchObject({
      ownerRunId: source.id, refsInitialized: true, status: "pending-review",
      after: [{ name: "main", sha: baseline }, { name: "dev", sha: baseline }],
    });
  });

  it("claims the binding before workspace creation can race with a repair", async () => {
    const current = await fixture();
    await current.git("branch", "main");
    const baseline = await current.git("rev-parse", "main");
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Advance trunk");
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap(1);
    const attempt = current.run(goal);
    let created!: () => void;
    let release!: () => void;
    const creation = new Promise<void>(resolve => { created = resolve; });
    const continuation = new Promise<void>(resolve => { release = resolve; });
    const create = current.create.getMockImplementation()!;
    current.create.mockImplementation(async input => {
      const handle = await create(input);
      created();
      await continuation;
      return handle;
    });
    const execution = current.executor.startRun(selected.config, goal, attempt);
    try {
      await creation;
      await current.git("branch", "-D", "main");
      const repaired = await current.registry.prepareExecution(scope, await current.resolver.resolve(scope));
      expect(repaired.baseBranch).toBe("main");
      expect(repaired.executionBaselineLocked).toBe(true);
    } finally {
      release();
      await execution;
    }
    expect(attempt.baseBranch).toBe("main");
    expect(attempt.baseSha).toBe(baseline);
  });

  it("rejects an execution with a stale binding after another request repairs it", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const stale = { ...selected.config, baseBranch: "main" };
    await expect(current.registry.claimExecution(stale)).rejects.toMatchObject({ code: "GOAL_CHANGED" });
    expect((await current.registry.get(scope))?.executionBaselineLocked).not.toBe(true);
  });

  it("does not write refs or create a worktree after a pause during provider readiness", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    const providers = current.paseo.providers;
    const ready = providers.waitForReady.bind(providers);
    vi.spyOn(providers, "waitForReady").mockImplementation(async (...args) => {
      const result = await ready(...args);
      const settings = await current.registry.readSettings(scope);
      await current.registry.saveSettings({ workspaceId: scope, revision: settings.revision, values: { paused: true } });
      return result;
    });
    const executor = new PaseoExecutor({
      paseo: current.paseo, claimExecution: config => current.registry.claimExecution(config),
      assertMayContinue: async () => {
        if ((await current.registry.get(scope))?.paused) throw new Error("Project paused");
      },
    });
    await expect(executor.startRun(selected.config, goal, current.run(goal))).rejects.toThrow("Project paused");
    expect(await current.git("for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/trunk");
    expect(current.create).not.toHaveBeenCalled();
    expect(current.agents.create).not.toHaveBeenCalled();
  });

  it("rechecks a pause between creating main and dev", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    let paused = false;
    const executor = new PaseoExecutor({
      paseo: current.paseo,
      command: async (argv, options) => {
        const result = await runCommand(argv, options);
        if (argv[1] === "update-ref" && argv.includes("refs/heads/main")) paused = true;
        return result;
      },
      assertMayContinue: async () => { if (paused) throw new Error("Project paused"); },
    });
    await expect(executor.startRun(selected.config, goal, current.run(goal))).rejects.toThrow("Project paused");
    expect(await current.git("for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/main\nrefs/heads/trunk");
    expect(current.create).not.toHaveBeenCalled();
  });

  it.each(["trunk~1", "trunk^", "trunk@{0}", "refs/heads/trunk~1"])("rejects revision expression %s as a branch", async branch => {
    const current = await fixture();
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Second commit");
    await expect(requireBaseCommit(current.repo, branch)).rejects.toThrow(/base branch is unavailable/);
  });

  it("reports complete documents with only main as incomplete without creating dev", async () => {
    const current = await fixture();
    await current.git("branch", "-m", "main");
    await mkdir(join(current.repo, "docs"));
    for (const path of ["AGENTS.md", "LESSONS.md", "docs/code-standards.md"]) await writeFile(join(current.repo, path), "Existing decisions\n");
    expect(await inspectProjectWorkflow(current.repo)).toMatchObject({
      status: "incomplete", missingPaths: [], missingBranches: ["dev"],
      branches: [{ name: "main", sha: await current.git("rev-parse", "main") }, { name: "dev", sha: null }],
    });
    const selected = await current.registry.select(scope);
    await expect(requireWorkflowReady(selected.config, { workflowBootstrap: false } as GoalRecord)).rejects.toThrow(/dev/);
    expect((await runCommand(["git", "show-ref", "--verify", "refs/heads/dev"], { cwd: current.repo })).exitCode).not.toBe(0);
  });

  it("creates main and dev before worktree creation without changing the bound trunk or dirty index", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const baseline = await current.git("rev-parse", "trunk");
    await writeFile(join(current.repo, "README.md"), "Staged\n");
    await current.git("add", "README.md");
    await writeFile(join(current.repo, "README.md"), "Unstaged\n");
    const index = await readFile(join(current.repo, ".git/index"));
    const create = current.create.getMockImplementation()!;
    current.create.mockImplementation(async input => {
      expect(await current.git("rev-parse", "refs/heads/main")).toBe(baseline);
      expect(await current.git("rev-parse", "refs/heads/dev")).toBe(baseline);
      expect(input.source.baseBranch).toBe("trunk");
      return create(input);
    });
    const goal = await current.bootstrap();
    const attempt = current.run(goal);
    await current.executor.startRun(selected.config, goal, attempt);
    expect(attempt.baseSha).toBe(baseline);
    expect(await current.git("symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
    expect(await readFile(join(current.repo, ".git/index"))).toEqual(index);
    expect(await readFile(join(current.repo, "README.md"), "utf8")).toBe("Unstaged\n");
    expect((await current.registry.get(scope))?.baseBranch).toBe("trunk");
    for (const [request] of current.agents.create.mock.calls as unknown as [{ prompt: string }][]) {
      expect(request.prompt).toContain("Delivery baseline: trunk");
      expect(request.prompt).toContain("goal/");
      expect(request.prompt).toContain("main");
      expect(request.prompt).toContain("dev");
    }
  });

  it("preserves the confirmed file-only bootstrap contract without creating refs", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.service.create({ workspaceId: scope, workflowBootstrap: true, rawInput: "Legacy file initialization" });
    const legacy = workflowBootstrapSpec(1);
    await current.service.propose(goal.id, legacy);
    const confirmed = await current.service.confirm(goal.id, legacy);
    await current.executor.startRun(selected.config, confirmed, current.run(confirmed));
    expect(await current.git("for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/trunk");
    expect((await current.service.get(goal.id)).spec).toEqual(legacy);
    expect((current.agents.create.mock.calls as unknown as [{ prompt: string }][])[0][0].prompt).toContain("legacy file-only");
  });

  it("does not create refs for an ordinary Goal even with workflow checks delegated", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = { ...await current.bootstrap(), workflowBootstrap: false };
    await new PaseoExecutor({ paseo: current.paseo }).startRun(selected.config, goal, current.run(goal));
    expect(await current.git("for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/trunk");
  });

  it("executes a newly confirmed initialization Goal in a trunk repository", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    const attempt = current.run(goal);
    await expect(current.executor.startRun(selected.config, goal, attempt)).resolves.toMatchObject({ status: "idle" });
    expect(selected.config.baseBranch).toBe("trunk");
    expect(attempt.baseSha).toBe(await current.git("rev-parse", "trunk"));
    expect(goal.spec).toEqual(workflowBootstrapSpec());
  });

  it("repairs a persisted invalid binding when retrying an already generated Goal without reselection", async () => {
    const current = await fixture();
    const stale = ProjectConfigSchema.parse({
      schemaVersion: 3, scope, projectId: "baseline", repoPath: current.repo, kind: "git",
      baseBranch: "main", provider: "codex/test", boundAt: now, lastSeenAt: now,
    });
    await current.store.write("project-configs", workspaceStateKey(scope), stale);
    const goal = await current.bootstrap();
    const failed = { ...current.run(goal), status: "failed", stopReason: "Base branch not found: main", finishedAt: now };
    await current.store.write("runs", failed.id, { ...failed, ownerWorkspaceId: scope });
    expect((await current.registry.get(scope))?.baseBranch).toBe("main");
    const config = await current.registry.prepareExecution(scope, await current.resolver.resolve(scope));
    const retry = { ...current.run(goal), id: "retry", attempt: 2 };
    await expect(current.executor.retryImplementation(config, goal, failed, retry, failed.stopReason)).resolves.toMatchObject({ status: "idle" });
    expect(config.baseBranch).toBe("trunk");
    expect((await current.registry.get(scope))?.baseBranch).toBe("trunk");
    expect(retry.baseSha).toBe(await current.git("rev-parse", "trunk"));
    expect((await current.store.read<WorkflowRun>("runs", failed.id))?.baseSha).toBeUndefined();
    expect(goal.spec).toEqual(workflowBootstrapSpec());
    await current.git("remote", "add", "origin", "https://github.com/example/workflow.git");
    const command = vi.fn(async (_argv: string[]) => ({ exitCode: 0, stdout: "[]", stderr: "", timedOut: false, durationMs: 1 }));
    const github = new GitHubDelivery({ repoPath: current.repo, command });
    await github.findPr({ workspace: (await current.registry.get(scope))!, branch: `goal/${goal.id}` });
    await current.store.write("runs", retry.id, { ...retry, headSha: retry.baseSha });
    await current.store.write("effects", `${goal.id}-pr`, {
      schemaVersion: 1, id: `${goal.id}-pr`, goalId: goal.id, kind: "pr", status: "pending",
      branch: `goal/${goal.id}`, sha: retry.baseSha,
    });
    await reconcileGoalEffects({
      store: current.store, goalId: goal.id,
      deliveries: async () => ({
        git: new GitDelivery({ cwd: current.repo }), github,
        baseBranch: (await current.registry.get(scope))!.baseBranch,
      }),
    });
    expect(command).toHaveBeenCalledTimes(2);
    for (const [argv] of command.mock.calls) {
      expect(argv.slice(-2)).toEqual(["--base", "trunk"]);
    }
  });

  it("ignores a main tag when the actual branch is trunk", async () => {
    const current = await fixture();
    await current.git("tag", "main");
    const selected = await current.registry.select(scope);
    expect(selected.config.baseBranch).toBe("trunk");
    const goal = await current.bootstrap();
    await expect(current.executor.startRun(selected.config, goal, current.run(goal))).resolves.toMatchObject({ status: "idle" });
  });

  it("records the branch commit instead of an ambiguous same-name tag", async () => {
    const current = await fixture();
    await current.git("branch", "main");
    await current.git("tag", "main");
    await current.git("checkout", "main");
    await writeFile(join(current.repo, "README.md"), "Updated project\n");
    await current.git("add", "README.md");
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Update");
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    const attempt = current.run(goal);
    await current.executor.startRun(selected.config, goal, attempt);
    expect(attempt.baseSha).toBe(await current.git("rev-parse", "refs/heads/main"));
    expect(attempt.baseSha).not.toBe(await current.git("rev-parse", "refs/tags/main"));
  });

  it.each(["main", "trunk"])("executes from an origin-only %s base and keeps a short PR branch name", async branch => {
    const current = await fixture();
    await current.git("update-ref", `refs/remotes/origin/${branch}`, await current.git("rev-parse", "trunk"));
    await current.git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
    await current.git("checkout", "--detach");
    await current.git("branch", "-D", "trunk");
    const selected = await current.registry.select(scope);
    expect(selected.config.baseBranch).toBe(branch);
    const goal = await current.bootstrap();
    const attempt = current.run(goal);
    await current.executor.startRun(selected.config, goal, attempt);
    expect(attempt.baseSha).toBe(await current.git("rev-parse", `refs/remotes/origin/${branch}`));
    expect((await current.registry.get(scope))?.baseBranch).toBe(branch);
  });

  it("does not replace a recorded baseline when restarting before worktree creation", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    const attempt = { ...current.run(goal), baseSha: await current.git("rev-parse", "trunk") };
    const baseline = attempt.baseSha;
    await writeFile(join(current.repo, "README.md"), "Advanced baseline\n");
    await current.git("add", "README.md");
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Advance");
    await expect(current.executor.resumeRun(goal, attempt)).rejects.toMatchObject({ code: "HEAD_CHANGED" });
    expect(attempt.baseSha).toBe(baseline);
    expect(current.create).not.toHaveBeenCalled();
    expect(selected.config.baseBranch).toBe("trunk");
  });

  it.each([
    { git: false, empty: false, reason: /not a Git repository/ },
    { git: true, empty: true, reason: /no commits/ },
  ])("distinguishes unusable repositories before invoking Paseo: $reason", async ({ git, empty, reason }) => {
    const current = await fixture({ git, empty });
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    await expect(current.executor.startRun(selected.config, goal, current.run(goal))).rejects.toThrow(reason);
    expect(current.create).not.toHaveBeenCalled();
    expect(current.agents.create).not.toHaveBeenCalled();
  });

  it("keeps a missing bound branch when a prior run has a confirmed baseline", async () => {
    const current = await fixture();
    await current.git("branch", "main");
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    const attempt = { ...current.run(goal), ownerWorkspaceId: scope, baseSha: await current.git("rev-parse", "main") };
    await current.store.write("runs", attempt.id, attempt);
    await current.git("branch", "-D", "main");
    const config = await current.registry.prepareExecution(scope, await current.resolver.resolve(scope));
    expect(config.baseBranch).toBe("main");
    expect(config.bindingVersion).toBe(selected.config.bindingVersion);
    await expect(current.executor.startRun(config, goal, attempt)).rejects.toThrow(/base branch is unavailable/);
    expect((await current.registry.get(scope))?.baseBranch).toBe("main");
    expect(attempt.baseSha).toBe(await current.git("rev-parse", "trunk"));
    expect(current.create).not.toHaveBeenCalled();
  });

  it.each([1, 2] as const)("records the actual worktree HEAD after an origin refresh under bootstrap spec v%s", async version => {
    const current = await fixture();
    const cached = await current.git("rev-parse", "trunk");
    await current.git("update-ref", "refs/remotes/origin/main", cached);
    const selected = await current.registry.select(scope);
    await writeFile(join(current.repo, "README.md"), "New remote baseline\n");
    await current.git("add", "README.md");
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Advance remote");
    const refreshed = await current.git("rev-parse", "trunk");
    const create = current.create.getMockImplementation()!;
    current.create.mockImplementation(async input => {
      await current.git("update-ref", "refs/remotes/origin/main", refreshed);
      return create(input);
    });
    const goal = await current.bootstrap(version);
    const attempt = current.run(goal);
    await current.executor.startRun(selected.config, goal, attempt);
    expect(attempt.baseSha).toBe(version === 1 ? refreshed : cached);
    expect(attempt.baseSha).toBe(await current.git("-C", attempt.worktreePath!, "rev-parse", "HEAD"));
    expect((await current.registry.get(scope))?.baseBranch).toBe("main");
  });

  it("keeps history reads independent of host connectivity and execution scans", async () => {
    const current = await fixture();
    const stale = ProjectConfigSchema.parse({
      schemaVersion: 3, scope, projectId: "baseline", repoPath: current.repo, kind: "git",
      baseBranch: "main", boundAt: now, lastSeenAt: now,
    });
    await current.store.write("project-configs", workspaceStateKey(scope), stale);
    const resolve = vi.spyOn(current.resolver, "resolve").mockRejectedValue(new Error("Host disconnected"));
    const list = vi.spyOn(current.store, "list");
    expect(await current.registry.get(scope)).toEqual(stale);
    expect(resolve).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("keeps a valid frozen branch when host defaults or available branches change", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    await current.git("branch", "main");
    const config = await current.registry.prepareExecution(scope, await current.resolver.resolve(scope));
    expect(config.baseBranch).toBe("trunk");
    expect(config.bindingVersion).toBe(selected.config.bindingVersion);
  });

  it("does not guess a base or scan Goal history for ambiguous branches", async () => {
    const current = await fixture();
    await current.git("branch", "develop");
    const selected = await current.registry.select(scope);
    const list = vi.spyOn(current.store, "list");
    const config = await current.registry.prepareExecution(scope, await current.resolver.resolve(scope));
    expect(config).toEqual(selected.config);
    expect(list).not.toHaveBeenCalled();
    const goal = await current.bootstrap();
    await expect(current.executor.startRun(config, goal, current.run(goal))).rejects.toThrow(/base branch is unavailable/);
    expect(current.create).not.toHaveBeenCalled();
  });

  it("does not use HEAD as a branch even though HEAD names a valid commit", async () => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    await expect(current.executor.startRun({ ...selected.config, baseBranch: "HEAD" }, goal, current.run(goal))).rejects.toThrow(/base branch is unavailable/);
    expect(current.create).not.toHaveBeenCalled();
  });

  it.each(["resume", "retry"])("rechecks an unstarted worktree with a mismatched initial HEAD on %s", async action => {
    const current = await fixture();
    const selected = await current.registry.select(scope);
    const goal = await current.bootstrap();
    const source = { ...current.run(goal), ownerWorkspaceId: scope, baseSha: await current.git("rev-parse", "trunk") };
    const create = current.create.getMockImplementation()!;
    current.create.mockImplementation(async input => {
      const handle = await create(input);
      await current.git("-C", handle.directory, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Unexpected head");
      return handle;
    });
    await expect(current.executor.startRun(selected.config, goal, source)).rejects.toMatchObject({ code: "HEAD_CHANGED" });
    expect(source.workspaceId).toBe("execution");
    expect(source.agentIds).toEqual([]);
    const baseline = source.baseSha;
    const continuation = action === "resume"
      ? current.executor.resumeRun(goal, source)
      : current.executor.retryImplementation(selected.config, goal, source, { ...current.run(goal), id: "retry", attempt: 2 }, "Initial HEAD mismatch");
    await expect(continuation).rejects.toMatchObject({ code: "HEAD_CHANGED" });
    expect(source.baseSha).toBe(baseline);
    expect(current.agents.create).not.toHaveBeenCalled();
    expect(current.create).toHaveBeenCalledOnce();
  });

  it.each(["directory", "non_git"] as const)("repairs a historical %s binding once the same project is now Git", async kind => {
    const current = await fixture();
    await current.store.write("project-configs", workspaceStateKey(scope), ProjectConfigSchema.parse({
      schemaVersion: 3, scope, projectId: "baseline", repoPath: current.repo, kind,
      baseBranch: "main", provider: "codex/test", boundAt: now, lastSeenAt: now,
    }));
    const config = await current.registry.prepareExecution(scope, await current.resolver.resolve(scope));
    expect(config.baseBranch).toBe("trunk");
    expect(config.kind).toBe("git");
    const goal = await current.bootstrap();
    await expect(current.executor.startRun(config, goal, current.run(goal))).resolves.toMatchObject({ status: "idle" });
    expect((await current.registry.get(scope))?.baseBranch).toBe("trunk");
  });
});

describe("create-only workflow branches", () => {
  it("uses origin commits for missing local main/dev and preserves existing local branches", async () => {
    const current = await fixture();
    const stable = await current.git("rev-parse", "trunk");
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Development");
    const development = await current.git("rev-parse", "trunk");
    await current.git("update-ref", "refs/remotes/origin/main", stable);
    await current.git("update-ref", "refs/remotes/origin/dev", development);
    await ensureWorkflowBranches(current.repo, "trunk");
    expect(await current.git("rev-parse", "refs/heads/main")).toBe(stable);
    expect(await current.git("rev-parse", "refs/heads/dev")).toBe(development);
    await current.git("update-ref", "refs/remotes/origin/main", development);
    await current.git("update-ref", "refs/remotes/origin/dev", stable);
    await ensureWorkflowBranches(current.repo, "trunk");
    expect(await current.git("rev-parse", "refs/heads/main")).toBe(stable);
    expect(await current.git("rev-parse", "refs/heads/dev")).toBe(development);
  });

  it("supports concurrent initialization and retry after partial success", async () => {
    const current = await fixture();
    let interrupted = true;
    const command: typeof runCommand = async (argv, options) => {
      if (argv[1] === "update-ref" && argv.includes("refs/heads/dev") && interrupted) {
        interrupted = false;
        throw new Error("Interrupted before dev");
      }
      return runCommand(argv, options);
    };
    await expect(ensureWorkflowBranches(current.repo, "trunk", command)).rejects.toThrow("Interrupted");
    const stable = await current.git("rev-parse", "refs/heads/main");
    await Promise.all(Array.from({ length: 4 }, () => ensureWorkflowBranches(current.repo, "trunk")));
    expect(await current.git("rev-parse", "refs/heads/main")).toBe(stable);
    expect(await current.git("rev-parse", "refs/heads/dev")).toBe(stable);
  });

  it("does not report a failed ref creation as success or overwrite a racing creator", async () => {
    const current = await fixture();
    const baseline = await current.git("rev-parse", "trunk");
    await current.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Other");
    const other = await current.git("rev-parse", "trunk");
    await current.git("branch", "baseline", baseline);
    let race = true;
    const command: typeof runCommand = async (argv, options) => {
      if (argv[1] === "update-ref") {
        expect(argv).toEqual(["git", "update-ref", "--no-deref", expect.stringMatching(/^refs\/heads\/(main|dev)$/), expect.any(String), ""]);
        if (argv.includes("refs/heads/main") && race) {
          race = false;
          await current.git("branch", "main", other);
        } else {
          return { exitCode: 1, stdout: "", stderr: "Permission denied", timedOut: false, durationMs: 1 };
        }
      }
      return runCommand(argv, options);
    };
    await expect(ensureWorkflowBranches(current.repo, "baseline", command)).rejects.toThrow(/dev.*Permission denied/);
    expect(await current.git("rev-parse", "refs/heads/main")).toBe(other);
    await ensureWorkflowBranches(current.repo, "baseline");
    expect(await current.git("rev-parse", "refs/heads/dev")).toBe(other);
  });
});
