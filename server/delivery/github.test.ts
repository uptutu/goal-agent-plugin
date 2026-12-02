import { describe, expect, it, vi } from "vitest";
import { GitHubDelivery, GitDelivery, parseCheckStates, parsePullRequestList, parseRemoteRepository } from "./index";
import { evaluateMerge } from "../security/policy";
import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import { GoalRecordSchema, WorkflowRunSchema } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import type { CommandResult } from "../security/command";

const goal: GoalRecord = GoalRecordSchema.parse({ schemaVersion: 1, id: "g1", projectId: "p1", kind: "product", status: "approved", rawInput: "x", specRevision: 1, specHash: "a".repeat(64), acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false });
const workspace: ProjectConfig = ProjectConfigSchema.parse({ schemaVersion: 3, scope: projectScope("wks_1"), projectId: "paseo_1", repoPath: "/tmp/repo", baseBranch: "main", automationMode: "auto-low-risk", boundAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T00:00:00.000Z" });
const run: WorkflowRun = WorkflowRunSchema.parse({ schemaVersion: 1, id: "r1", goalId: "g1", attempt: 1, status: "running", baseSha: "a".repeat(40), headSha: "b".repeat(40), worktreePath: "/tmp/repo", agentIds: [], startedAt: "2026-12-01T00:00:00.000Z", currentStep: "verify" });
const passed: EvidenceRecord = { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "review", label: "review", status: "passed", required: true, observedSha: run.headSha!, createdAt: "2026-12-01T00:00:00.000Z", summary: "PASS" };

function result(partial: Partial<CommandResult>): CommandResult {
  return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...partial };
}

/**
 * A recording `gh`: it answers every subcommand the delivery uses with the answer the test
 * wants, and records the argv it was called with.
 */
function ghCommand(responses: { list?: unknown; create?: string; view?: unknown } = {}) {
  return vi.fn(async (argv: string[]) => {
    const subcommand = argv.slice(1, 3).join(" ");
    if (subcommand === "pr list") return result({ stdout: JSON.stringify(responses.list ?? []) });
    if (subcommand === "pr create") return result({ stdout: responses.create ?? "" });
    if (subcommand === "pr view") return result({ stdout: JSON.stringify(responses.view ?? {}) });
    return result({});
  });
}

function originRemote() {
  return vi.fn().mockResolvedValue(result({ stdout: "git@github.com:acme/widgets.git\n" }));
}

describe("delivery", () => {
  it("rejects forbidden diff paths before committing", async () => {
    const command = vi.fn().mockResolvedValue(result({ stdout: "src/ok.ts\0.env\0" }));
    const git = new GitDelivery({ cwd: "/tmp/repo", command });
    await expect(git.prepareBranch({ goal: { ...goal, boundaries: { allowPaths: [], forbidPaths: [".env"] } }, run, baseSha: "a".repeat(40), message: "test" })).rejects.toThrow(/forbidden|boundary/i);
    expect(command.mock.calls.some(([argv]) => argv[0] === "git")).toBe(true);
  });

  it("invokes git through its own executable", async () => {
    const command = vi.fn().mockResolvedValue(result({ stdout: "a".repeat(40) }));
    await new GitDelivery({ cwd: "/tmp/repo", command }).headSha("/tmp/repo");
    expect(command.mock.calls[0][0]).toEqual(["git", "rev-parse", "HEAD"]);
  });

  it("refuses stale head merges", async () => {
    const github = new GitHubDelivery({ command: vi.fn() });
    await expect(github.merge({ workspace, prNumber: 1, reviewedSha: "a".repeat(40), remoteHeadSha: "b".repeat(40), mergeMethod: "squash" })).rejects.toThrow(/head changed/i);
  });

  it("passes the reviewed SHA to gh", async () => {
    const command = vi.fn()
      .mockResolvedValueOnce(result({ stdout: "" }))
      .mockResolvedValueOnce(result({ stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: "c".repeat(40) }, mergedAt: "2026-12-01T00:00:00.000Z" }) }));
    const git = vi.fn().mockResolvedValue(result({ stdout: "git@github.com:acme/widgets.git\n" }));
    await new GitHubDelivery({ command, git }).merge({ workspace, prNumber: 42, reviewedSha: "a".repeat(40), remoteHeadSha: "a".repeat(40), mergeMethod: "squash" });
    expect(command.mock.calls[0][0]).toEqual(["gh", "pr", "merge", "42", "--repo", "acme/widgets", "--match-head-commit", "a".repeat(40), "--squash"]);
  });

  it("creates PRs against the Workspace base branch", async () => {
    const command = ghCommand({ create: "https://example.test/pull/7\n", view: { state: "OPEN", headRefOid: run.headSha } });
    const git = originRemote();
    const base = ProjectConfigSchema.parse({ ...workspace, baseBranch: "develop" });
    const pr = await new GitHubDelivery({ command, git }).createPr({ workspace: base, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! });
    expect(pr).toMatchObject({ number: 7, headSha: run.headSha });
    const create = command.mock.calls.find(([argv]) => argv[2] === "create");
    expect(create?.[0]).toEqual(["gh", "pr", "create", "--repo", "acme/widgets", "--base", "develop", "--head", "goal/g1", "--title", goal.spec?.title ?? goal.id, "--body", expect.any(String)]);
  });

  it("translates a local checkout into the repository the remote names", async () => {
    const command = ghCommand({ create: "https://example.test/pull/7\n", view: { state: "OPEN", headRefOid: run.headSha } });
    const git = originRemote();
    await new GitHubDelivery({ command, git }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! });
    expect(git).toHaveBeenCalledWith(["git", "remote", "get-url", "origin"], expect.objectContaining({ cwd: "/tmp/repo" }));
    const create = command.mock.calls.find(([argv]) => argv[2] === "create");
    expect(create?.[0]).toContain("--repo");
    expect(create?.[0]).toContain("acme/widgets");
    expect(create?.[0]).not.toContain("/tmp/repo");
  });

  it("fails closed instead of handing a local path to gh as a repository", async () => {
    const command = ghCommand({ create: "https://example.test/pull/7\n" });
    const git = vi.fn().mockResolvedValue(result({ exitCode: 128, stderr: "not a git repository" }));
    await expect(new GitHubDelivery({ command, git }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! })).rejects.toThrow(/origin remote/i);
    expect(command).not.toHaveBeenCalled();
  });

  it("fails closed for a host gh cannot address", async () => {
    const command = ghCommand({ create: "https://example.test/pull/7\n" });
    const git = vi.fn().mockResolvedValue(result({ stdout: "git@gitea.internal:acme/widgets.git\n" }));
    await expect(new GitHubDelivery({ command, git }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! })).rejects.toThrow(/gitea\.internal/i);
    expect(command).not.toHaveBeenCalled();
  });
});

describe("pull request delivery", () => {
  it("looks the pull request up by its head branch and base before opening one", async () => {
    const command = ghCommand({ create: "https://example.test/pull/7\n", view: { state: "OPEN", headRefOid: run.headSha } });
    await new GitHubDelivery({ command, git: originRemote() }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! });
    const list = command.mock.calls.find(([argv]) => argv[2] === "list");
    expect(list?.[0]).toEqual(["gh", "pr", "list", "--head", "goal/g1", "--state", "all", "--json", "number,url,state,headRefOid", "--repo", "acme/widgets", "--base", "main"]);
  });

  it("reuses the pull request that already carries the reviewed commit", async () => {
    const command = ghCommand({ list: [{ number: 9, url: "https://example.test/pull/9", state: "OPEN", headRefOid: run.headSha }] });
    const pr = await new GitHubDelivery({ command, git: originRemote() }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! });
    expect(pr).toMatchObject({ number: 9, headSha: run.headSha });
    expect(command.mock.calls.some(([argv]) => argv[2] === "create")).toBe(false);
  });

  it("never opens a second pull request while one carries another commit", async () => {
    const command = ghCommand({ list: [{ number: 9, state: "OPEN", headRefOid: "c".repeat(40) }] });
    await expect(new GitHubDelivery({ command, git: originRemote() }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! }))
      .rejects.toThrow(/another commit/i);
    expect(command.mock.calls.some(([argv]) => argv[2] === "create")).toBe(false);
  });

  it("refuses a pull request that carries another commit than the reviewed one", async () => {
    const command = ghCommand({ create: "https://example.test/pull/7\n", view: { state: "OPEN", headRefOid: "c".repeat(40) } });
    await expect(new GitHubDelivery({ command, git: originRemote() }).createPr({ workspace, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! }))
      .rejects.toThrow(/carries/i);
  });

  it("reads the pull request list gh prints", () => {
    expect(parsePullRequestList("[]")).toEqual([]);
    expect(parsePullRequestList('[{"number":9,"url":"https://example.test/pull/9","state":"OPEN","headRefOid":"abc"}]'))
      .toEqual([{ number: 9, url: "https://example.test/pull/9", state: "OPEN", headSha: "abc" }]);
    expect(() => parsePullRequestList("not json")).toThrow(/readable list/i);
  });
});

describe("required checks", () => {
  const origin = vi.fn().mockResolvedValue(result({ stdout: "git@github.com:acme/widgets.git\n" }));
  const checks = (stdout: string, stderr = "") => new GitHubDelivery({ command: vi.fn().mockResolvedValue(result({ stdout, stderr })), git: origin });

  it("reports queued checks as pending", async () => {
    const outcome = await checks('[{"name":"CI","state":"PENDING"}]').waitForChecks({ workspace, prNumber: 1, headSha: run.headSha! });
    expect(outcome.outcome).toBe("pending");
    expect(outcome.passed).toBe(false);
  });

  it("reports checks that have not registered yet as pending", async () => {
    const outcome = await checks("[]", "no checks reported on the 'goal/g1' branch").waitForChecks({ workspace, prNumber: 1, headSha: run.headSha! });
    expect(outcome.outcome).toBe("pending");
  });

  it("reports a failed check as a failure", async () => {
    const outcome = await checks('[{"name":"CI","state":"FAILURE"}]').waitForChecks({ workspace, prNumber: 1, headSha: run.headSha! });
    expect(outcome.outcome).toBe("failed");
  });

  it("reports green checks as passed", async () => {
    const outcome = await checks('[{"name":"CI","state":"SUCCESS"}]').waitForChecks({ workspace, prNumber: 1, headSha: run.headSha! });
    expect(outcome.outcome).toBe("passed");
    expect(outcome.passed).toBe(true);
  });

  it("treats an unreadable answer as pending, never as a failure", async () => {
    const outcome = await checks("", "gh: not authenticated").waitForChecks({ workspace, prNumber: 1, headSha: run.headSha! });
    expect(outcome.outcome).toBe("pending");
  });

  it("never passes when gh itself answered with an error", async () => {
    const github = new GitHubDelivery({ command: vi.fn().mockResolvedValue(result({ exitCode: 1, stdout: '[{"name":"CI","state":"SUCCESS"}]', stderr: "gh: server error" })), git: origin });
    const outcome = await github.waitForChecks({ workspace, prNumber: 1, headSha: run.headSha! });
    expect(outcome.outcome).toBe("pending");
    expect(outcome.passed).toBe(false);
  });
});

describe("delivery parsing", () => {
  it("reads the repository a remote names", () => {
    expect(parseRemoteRepository("git@github.com:acme/widgets.git")).toEqual({ host: "github.com", owner: "acme", repo: "widgets" });
    expect(parseRemoteRepository("https://github.com/acme/widgets.git")).toEqual({ host: "github.com", owner: "acme", repo: "widgets" });
    expect(parseRemoteRepository("ssh://git@github.com/acme/widgets.git")).toEqual({ host: "github.com", owner: "acme", repo: "widgets" });
  });

  it("has no repository for a local remote", () => {
    expect(parseRemoteRepository("/tmp/remote.git")).toBeNull();
    expect(parseRemoteRepository("")).toBeNull();
  });

  it("reads a check list and rejects anything else", () => {
    expect(parseCheckStates('[{"name":"CI","state":"SUCCESS"}]')).toEqual([{ name: "CI", state: "SUCCESS" }]);
    expect(parseCheckStates("not json")).toBeNull();
    expect(parseCheckStates("")).toBeNull();
  });
});

describe("merge policy", () => {
  const input = { workspace, goal, changedPaths: ["src/export.ts"], evidence: [passed], reviewedSha: run.headSha!, remoteHeadSha: run.headSha!, vetoWindowEnded: true, humanStopped: false };
  it("blocks required not_run evidence", () => {
    expect(evaluateMerge({ ...input, evidence: [{ ...passed, status: "not_run" }] })).toMatchObject({ allowed: false });
  });
  it("blocks stale head and auth changes", () => {
    expect(evaluateMerge({ ...input, remoteHeadSha: "c".repeat(40) }).allowed).toBe(false);
    expect(evaluateMerge({ ...input, changedPaths: ["src/auth/login.ts"] })).toMatchObject({ allowed: false, requiresHuman: true });
  });
  it("allows only low-risk after veto", () => {
    expect(evaluateMerge({ ...input, vetoWindowEnded: false }).allowed).toBe(false);
    expect(evaluateMerge(input).allowed).toBe(true);
  });
});
