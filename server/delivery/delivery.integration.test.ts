import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema, type GoalRecord, type WorkflowRun } from "../../shared/model";
import { GitDelivery, GitHubDelivery } from "./index";

const GH_SCRIPT = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG_FILE"
case "$1 $2" in
  "pr create") printf 'https://github.com/acme/widgets/pull/7\\n' ;;
  "pr checks") printf '[{"name":"CI","state":"SUCCESS"}]\\n' ;;
  "pr list") printf '%s\\n' "\${GH_PR_LIST:-[]}" ;;
  "pr view") printf '{"state":"OPEN","headRefOid":"%s","mergeCommit":null,"mergedAt":null}\\n' "\${GH_HEAD_SHA:-}" ;;
  "pr merge") printf 'merged\\n' ;;
esac
`;

let root = "";
let project = "";
let remote = "";
let binDir = "";
let logFile = "";
let previousPath: string | undefined;

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8" }).trim();
}

function goalWith(boundaries: { allowPaths?: string[]; forbidPaths?: string[] }): GoalRecord {
  return GoalRecordSchema.parse({
    schemaVersion: 1, id: "g1", projectId: "p1", kind: "product", status: "approved", rawInput: "x",
    specRevision: 1, specHash: "a".repeat(64), acceptance: [], boundaries: { allowPaths: [], forbidPaths: [], ...boundaries },
    riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false,
  });
}

function runFor(worktreePath: string, baseSha: string): WorkflowRun {
  return WorkflowRunSchema.parse({
    schemaVersion: 1, id: "r1", goalId: "g1", attempt: 1, status: "running", baseSha, headSha: baseSha,
    worktreePath, agentIds: [], startedAt: "2026-12-01T00:00:00.000Z", currentStep: "verify",
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "delivery-"));
  project = join(root, "project");
  remote = join(root, "remote.git");
  binDir = join(root, "bin");
  logFile = join(root, "gh.log");
  await mkdir(project, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, "gh"), GH_SCRIPT, { mode: 0o755 });
  git(root, "init", "-q", "--bare", remote);
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.name", "Delivery Test");
  git(project, "config", "user.email", "test@example.invalid");
  await writeFile(join(project, "readme.md"), "before\n");
  await writeFile(join(project, "old.txt"), "old\n");
  git(project, "add", ".");
  git(project, "commit", "-qm", "baseline");
  git(project, "remote", "add", "origin", remote);
  previousPath = process.env.PATH;
  process.env.PATH = `${binDir}:${previousPath ?? ""}`;
  process.env.GH_LOG_FILE = logFile;
  process.env.GH_HEAD_SHA = "b".repeat(40);
});

afterEach(async () => {
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
  delete process.env.GH_LOG_FILE;
  delete process.env.GH_HEAD_SHA;
  delete process.env.GH_PR_LIST;
  await rm(root, { recursive: true, force: true });
});

describe("git delivery against a real repository", () => {
  it("pushes and confirms against the pinned remote despite changes to origin and pushInsteadOf", async () => {
    const replacement = join(root, "replacement.git");
    git(root, "init", "-q", "--bare", replacement);
    git(project, "remote", "set-url", "origin", replacement);
    git(project, "config", `url.${replacement}.pushInsteadOf`, remote);
    const sha = git(project, "rev-parse", "HEAD");
    const run = runFor(project, sha);
    await expect(new GitDelivery({ cwd: project }).push({
      goal: goalWith({}), run, branch: "goal/pinned", createOnly: true, remoteUrl: remote,
    })).resolves.toEqual({ headSha: sha });
    expect(git(remote, "rev-parse", "refs/heads/goal/pinned")).toBe(sha);
    expect(git(replacement, "for-each-ref", "--format=%(refname)")).toBe("");
  });

  it("rejects insteadOf rewriting the pinned URL before touching either repository", async () => {
    const replacement = join(root, "replacement.git");
    git(root, "init", "-q", "--bare", replacement);
    git(project, "config", `url.${replacement}.insteadOf`, remote);
    const sha = git(project, "rev-parse", "HEAD");
    const run = runFor(project, sha);
    await expect(new GitDelivery({ cwd: project }).push({
      goal: goalWith({}), run, branch: "goal/pinned", remoteUrl: remote,
    })).rejects.toThrow("Git URL rewriting changed the pinned delivery remote");
    for (const repository of [remote, replacement]) {
      expect(git(repository, "for-each-ref", "--format=%(refname)")).toBe("");
    }
  });

  it("pushes to the pinned repository when URL rewriting changes during the final gate", async () => {
    const replacement = join(root, "replacement.git");
    git(root, "init", "-q", "--bare", replacement);
    const sha = git(project, "rev-parse", "HEAD");
    const run = runFor(project, sha);

    await expect(new GitDelivery({ cwd: project }).push({
      goal: goalWith({}), run, branch: "goal/pinned", createOnly: true, remoteUrl: remote,
      beforePush: async () => {
        git(project, "config", `url.${replacement}.insteadOf`, remote);
        git(project, "config", "--add", `url.${replacement}.insteadOf`, "goal-agent-delivery:");
        git(project, "config", `url.${replacement}.pushInsteadOf`, "goal-agent-delivery:");
      },
    })).resolves.toEqual({ headSha: sha });

    expect(git(remote, "rev-parse", "refs/heads/goal/pinned")).toBe(sha);
    expect(git(replacement, "for-each-ref", "--format=%(refname)")).toBe("");
  });

  it("stops before writing to Git when the final delivery gate rejects", async () => {
    const sha = git(project, "rev-parse", "HEAD");
    const run = runFor(project, sha);
    await expect(new GitDelivery({ cwd: project }).push({
      goal: goalWith({}), run, branch: "goal/paused", createOnly: true,
      beforePush: async () => { throw new Error("Project paused"); },
    })).rejects.toThrow("Project paused");
    expect(git(remote, "for-each-ref", "--format=%(refname)")).toBe("");
  });

  it("collects tracked, staged, untracked, deleted and pre-committed work", async () => {
    const base = git(project, "rev-parse", "HEAD");
    await writeFile(join(project, "committed.txt"), "by the agent\n");
    git(project, "add", "committed.txt");
    git(project, "commit", "-qm", "agent commit");
    await writeFile(join(project, "readme.md"), "after\n");
    await writeFile(join(project, "staged.txt"), "staged\n");
    git(project, "add", "staged.txt");
    await writeFile(join(project, "新 文件.txt"), "unicode\n");
    await rm(join(project, "old.txt"));

    const delivery = new GitDelivery({ cwd: project });
    const run = runFor(project, base);
    const prepared = await delivery.prepareBranch({ goal: goalWith({}), run, baseSha: base, message: "delivery" });

    expect(prepared.changedPaths.sort()).toEqual(["committed.txt", "readme.md", "staged.txt", "新 文件.txt", "old.txt"].sort());
    expect(git(project, "show", "--name-only", "-z", "--format=", prepared.headSha).split("\0").filter(Boolean).sort())
      .toEqual(["readme.md", "staged.txt", "新 文件.txt", "old.txt"].sort());
    expect(git(project, "status", "--porcelain")).toBe("");
  });

  it("keeps the commit an agent already made and writes no empty commit", async () => {
    const base = git(project, "rev-parse", "HEAD");
    await writeFile(join(project, "committed.txt"), "by the agent\n");
    git(project, "add", "committed.txt");
    git(project, "commit", "-qm", "agent commit");
    const agentHead = git(project, "rev-parse", "HEAD");

    const delivery = new GitDelivery({ cwd: project });
    const prepared = await delivery.prepareBranch({ goal: goalWith({}), run: runFor(project, base), baseSha: base, message: "delivery" });

    expect(prepared.headSha).toBe(agentHead);
    expect(prepared.changedPaths).toEqual(["committed.txt"]);
    expect(git(project, "rev-list", "--count", `${base}..HEAD`)).toBe("1");
  });

  it("reports both sides of a rename", async () => {
    const base = git(project, "rev-parse", "HEAD");
    git(project, "mv", "old.txt", "renamed.txt");
    const delivery = new GitDelivery({ cwd: project });
    const prepared = await delivery.prepareBranch({ goal: goalWith({}), run: runFor(project, base), baseSha: base, message: "delivery" });
    expect(prepared.changedPaths.sort()).toEqual(["old.txt", "renamed.txt"]);
  });

  it("refuses a final diff that leaves the boundary", async () => {
    const base = git(project, "rev-parse", "HEAD");
    await writeFile(join(project, ".env"), "SECRET=1\n");
    git(project, "add", ".env");
    git(project, "commit", "-qm", "agent commit");
    const delivery = new GitDelivery({ cwd: project });
    await expect(delivery.prepareBranch({ goal: goalWith({ forbidPaths: [".env"] }), run: runFor(project, base), baseSha: base, message: "delivery" }))
      .rejects.toThrow(/forbidden|boundary/i);
  });

  it("pushes the reviewed commit to a local remote", async () => {
    const base = git(project, "rev-parse", "HEAD");
    await writeFile(join(project, "readme.md"), "after\n");
    const delivery = new GitDelivery({ cwd: project });
    const run = runFor(project, base);
    const prepared = await delivery.prepareBranch({ goal: goalWith({}), run, baseSha: base, message: "delivery" });
    const pushed = await delivery.push({ goal: goalWith({}), run: { ...run, headSha: prepared.headSha }, branch: "goal/g1", sha: prepared.headSha });
    expect(pushed.headSha).toBe(prepared.headSha);
    expect(git(remote, "rev-parse", "refs/heads/goal/g1")).toBe(prepared.headSha);
  });

  it("recovers a push once without overwriting an existing branch", async () => {
    const base = git(project, "rev-parse", "HEAD");
    await writeFile(join(project, "readme.md"), "after\n");
    const delivery = new GitDelivery({ cwd: project });
    const initial = runFor(project, base);
    const goal = goalWith({});
    const prepared = await delivery.prepareBranch({ goal, run: initial, baseSha: base, message: "delivery" });
    const run = { ...initial, headSha: prepared.headSha };
    git(project, "push", "-q", "origin", `${base}:refs/heads/goal/already-created`);
    await expect(delivery.push({ goal, run, branch: "goal/already-created", createOnly: true })).rejects.toThrow(/stale info/);
    expect(git(remote, "rev-parse", "refs/heads/goal/already-created")).toBe(base);
    const input = { goal, run, branch: "goal/g1", createOnly: true };
    await expect(delivery.push(input)).resolves.toEqual({ headSha: prepared.headSha });
    await expect(delivery.push(input)).resolves.toEqual({ headSha: prepared.headSha });
  });

  it("reports tracked changes in the worktree", async () => {
    const delivery = new GitDelivery({ cwd: project });
    expect(await delivery.hasTrackedChanges(project)).toBe(false);
    await writeFile(join(project, "readme.md"), "after\n");
    expect(await delivery.hasTrackedChanges(project)).toBe(true);
    git(project, "checkout", "-q", "--", "readme.md");
    expect(await delivery.hasTrackedChanges(project)).toBe(false);
  });

  it("refuses to push a worktree that moved after the review", async () => {
    const base = git(project, "rev-parse", "HEAD");
    await writeFile(join(project, "readme.md"), "after\n");
    const delivery = new GitDelivery({ cwd: project });
    const run = runFor(project, base);
    const prepared = await delivery.prepareBranch({ goal: goalWith({}), run, baseSha: base, message: "delivery" });
    await writeFile(join(project, "readme.md"), "moved again\n");
    git(project, "commit", "-qam", "later commit");
    await expect(delivery.push({ goal: goalWith({}), run: { ...run, headSha: prepared.headSha }, branch: "goal/g1", sha: prepared.headSha })).rejects.toThrow(/head changed|moved/i);
    expect(git(project, "ls-remote", "--heads", "origin", "goal/g1")).toBe("");
  });
});

describe("github delivery with a recording gh", () => {
  it("asks gh for the repository the origin remote names", async () => {
    git(project, "remote", "set-url", "origin", "git@github.com:acme/widgets.git");
    const delivery = new GitHubDelivery();
    const workspace = { repoPath: project, baseBranch: "main" } as never;
    const pr = await delivery.createPr({
      workspace, goal: goalWith({}), run: runFor(project, "a".repeat(40)), evidence: [], branch: "goal/g1", headSha: "b".repeat(40),
    });
    expect(pr.number).toBe(7);
    // The pull request body spans several lines, so only the recorded commands are read.
    const calls = (await readFile(logFile, "utf8")).split("\n").filter((line) => line.startsWith("pr "));
    const create = calls.find((call) => call.startsWith("pr create"));
    expect(create).toBeDefined();
    expect(create).toContain("--repo acme/widgets");
    expect(create).not.toContain(project);
    expect(create).not.toContain(root);
    expect(calls.filter((call) => !call.includes("--repo acme/widgets"))).toEqual([]);
  });

  it("never opens a second pull request while one carries the reviewed commit", async () => {
    git(project, "remote", "set-url", "origin", "git@github.com:acme/widgets.git");
    process.env.GH_PR_LIST = JSON.stringify([{ number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN", headRefOid: "b".repeat(40) }]);
    const delivery = new GitHubDelivery();
    const workspace = { repoPath: project, baseBranch: "main" } as never;
    const pr = await delivery.createPr({
      workspace, goal: goalWith({}), run: runFor(project, "a".repeat(40)), evidence: [], branch: "goal/g1", headSha: "b".repeat(40),
    });
    expect(pr).toMatchObject({ number: 9, headSha: "b".repeat(40) });
    const calls = (await readFile(logFile, "utf8")).split("\n").filter((line) => line.startsWith("pr "));
    expect(calls.some((call) => call.startsWith("pr create"))).toBe(false);
    expect(calls[0]).toContain("pr list");
    expect(calls[0]).toContain("--head goal/g1");
  });

  it("refuses a pull request that carries another commit than the reviewed one", async () => {
    git(project, "remote", "set-url", "origin", "git@github.com:acme/widgets.git");
    process.env.GH_HEAD_SHA = "c".repeat(40);
    const delivery = new GitHubDelivery();
    const workspace = { repoPath: project, baseBranch: "main" } as never;
    await expect(delivery.createPr({
      workspace, goal: goalWith({}), run: runFor(project, "a".repeat(40)), evidence: [], branch: "goal/g1", headSha: "b".repeat(40),
    })).rejects.toThrow(/carries/i);
  });

  it("never passes a local path as the repository", async () => {
    const delivery = new GitHubDelivery();
    const workspace = { repoPath: project, baseBranch: "main" } as never;
    await expect(delivery.createPr({
      workspace, goal: goalWith({}), run: runFor(project, "a".repeat(40)), evidence: [], branch: "goal/g1", headSha: "b".repeat(40),
    })).rejects.toThrow(/origin remote/i);
    await expect(readFile(logFile, "utf8")).rejects.toThrow();
  });

  it("reads the check state from gh", async () => {
    git(project, "remote", "set-url", "origin", "git@github.com:acme/widgets.git");
    const delivery = new GitHubDelivery();
    const outcome = await delivery.waitForChecks({ workspace: { repoPath: project } as never, prNumber: 7, headSha: "b".repeat(40) });
    expect(outcome.outcome).toBe("passed");
    const calls = (await readFile(logFile, "utf8")).split("\n").filter((line) => line.startsWith("pr "));
    expect(calls[0]).toContain("pr checks 7");
    expect(calls[0]).toContain("--repo acme/widgets");
  });
});
