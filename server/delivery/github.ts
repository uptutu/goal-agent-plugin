import { randomUUID } from "node:crypto";
import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";

export type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;

/** The two executables this adapter drives. Each is invoked with its own name, never bare. */
export const GIT_EXECUTABLE = "git";
export const GH_EXECUTABLE = "gh";

/** Message of the error raised when a delivery has nothing to deliver. */
export const NO_CHANGES = "No changes to commit";
type GitRemoteTarget = { name: string; config: string[] };

/**
 * Runs an argv and turns a missing executable into an explicit domain error. Without this the
 * spawn failure surfaces as a bare ENOENT and the caller cannot tell "git is not installed"
 * from "git refused the repository".
 */
async function execute(runner: CommandRunner, argv: string[], options: CommandOptions, executable: string): Promise<CommandResult> {
  try {
    return await runner(argv, options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DomainError("EFFECT_UNKNOWN", `${executable} executable not found: ${argv[0]}`);
    }
    throw error;
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Splits a NUL separated path list. Git writes raw file names this way: names keep their
 * spaces, non-ASCII characters and quotes, and a rename shows both of its sides.
 */
function parsePathList(stdout: string): string[] {
  return stdout.split("\0").filter((path) => path.length > 0);
}

/**
 * Git delivery. Every call names the `git` executable explicitly and runs inside the
 * execution worktree, so a delivery never touches the checkout the agent started from.
 */
export class GitDelivery {
  constructor(private options: { cwd: string; command?: CommandRunner; remote?: string }) {}
  private get remote(): string { return this.options.remote ?? "origin"; }
  private runner(): CommandRunner { return this.options.command ?? runCommand; }
  private async exec(argv: string[], cwd?: string): Promise<CommandResult> {
    return execute(this.runner(), [GIT_EXECUTABLE, ...argv], { cwd: cwd ?? this.options.cwd }, GIT_EXECUTABLE);
  }
  private async git(argv: string[], cwd?: string): Promise<string> {
    const result = await this.exec(argv, cwd);
    if (result.exitCode !== 0) throw new DomainError("VERIFICATION_FAILED", result.stderr || `git ${argv[0]} failed`);
    return result.stdout.trim();
  }
  /** Raw stdout of a git command, untrimmed: NUL separated path lists must not be touched. */
  private async gitRaw(argv: string[], cwd?: string): Promise<string> {
    const result = await execute(this.runner(), [GIT_EXECUTABLE, ...argv], { cwd: cwd ?? this.options.cwd, exactStdout: true }, GIT_EXECUTABLE);
    if (result.exitCode !== 0) throw new DomainError("VERIFICATION_FAILED", result.stderr || `git ${argv[0]} failed`);
    return result.stdout;
  }

  /** The commit the worktree currently points at. */
  async headSha(cwd?: string): Promise<string> {
    const sha = await this.git(["rev-parse", "HEAD"], cwd);
    if (!/^[a-f0-9]{40}$/i.test(sha)) throw new DomainError("EFFECT_UNKNOWN", "Could not read HEAD");
    return sha;
  }

  async hasTrackedChanges(cwd: string): Promise<boolean> {
    const result = await this.exec(["diff", "--quiet", "HEAD", "--"], cwd);
    if (result.exitCode > 1) throw new DomainError("VERIFICATION_FAILED", result.stderr || "Cannot inspect execution worktree");
    return result.exitCode !== 0;
  }

  /** Paths changed between two commits. Uncommitted work in the tree is not included. */
  async diffPaths(baseSha: string, headSha: string, cwd?: string): Promise<string[]> {
    return parsePathList(await this.gitRaw(["diff", "--name-only", "-z", "--no-renames", baseSha, headSha], cwd));
  }

  /**
   * Every path the worktree touches relative to base: commits made after base, staged
   * changes, unstaged edits, deletions and untracked files. An agent may leave any mixture of
   * those behind, so a delivery that only reads committed work would silently drop the rest.
   */
  async changedPaths(baseSha: string, cwd?: string): Promise<string[]> {
    const outputs = await Promise.all([
      this.gitRaw(["diff", "--name-only", "-z", "--no-renames", baseSha, "HEAD"], cwd),
      this.gitRaw(["diff", "--name-only", "-z", "--no-renames", "--cached"], cwd),
      this.gitRaw(["diff", "--name-only", "-z", "--no-renames"], cwd),
      this.gitRaw(["ls-files", "-z", "--others", "--exclude-standard"], cwd),
    ]);
    return unique(outputs.flatMap(parsePathList));
  }

  /**
   * Collects the worktree into one commit on the goal branch.
   *
   * Work the agent already committed is kept as it is — the delivery never writes an empty
   * commit on top of it — and the boundary rules are checked against the final diff, which is
   * the change that is actually delivered.
   */
  async prepareBranch(input: { goal: GoalRecord; run: WorkflowRun; baseSha?: string; message: string }): Promise<{ branch: string; headSha: string; changedPaths: string[] }> {
    const cwd = input.run.worktreePath ?? this.options.cwd;
    const branch = `goal/${input.goal.id}`;
    const base = input.baseSha ?? input.run.baseSha ?? await this.headSha(cwd);
    const pending = await this.changedPaths("HEAD", cwd);
    assertWithinBoundaries(input.goal, pending);
    if (pending.length) await this.git(["add", "-A"], cwd);
    const staged = parsePathList(await this.gitRaw(["diff", "--name-only", "-z", "--no-renames", "--cached"], cwd));
    if (staged.length) await this.git(["commit", "-m", input.message], cwd);
    const headSha = await this.headSha(cwd);
    const changedPaths = await this.diffPaths(base, headSha, cwd);
    if (!changedPaths.length) throw new DomainError("VERIFICATION_FAILED", NO_CHANGES);
    assertWithinBoundaries(input.goal, changedPaths);
    return { branch, headSha, changedPaths };
  }

  /**
   * Pushes the reviewed commit to the goal branch.
   *
   * The reviewed SHA is pushed, never whatever the worktree points at, and a worktree that
   * moved after the review is refused before anything is sent to the remote.
   */
  async push(input: { goal: GoalRecord; run: WorkflowRun; branch: string; sha?: string; createOnly?: boolean; remoteUrl?: string; beforePush?: () => Promise<void> }): Promise<{ headSha: string }> {
    const cwd = input.run.worktreePath ?? this.options.cwd;
    const expected = input.sha ?? input.run.headSha;
    if (!expected) throw new DomainError("EFFECT_UNKNOWN", "No reviewed commit to push");
    const head = await this.headSha(cwd);
    if (head !== expected) throw new DomainError("HEAD_CHANGED", "Worktree HEAD moved after the review");
    const target = await this.remoteTarget(cwd, input.remoteUrl);
    const ref = `refs/heads/${input.branch}`;
    if (!input.createOnly || await this.readRemoteHead(input.branch, target, cwd) !== expected) {
      const lease = input.createOnly ? [`--force-with-lease=${ref}:`] : [];
      await input.beforePush?.();
      const upstream = input.remoteUrl ? [] : ["--set-upstream"];
      await this.git([...target.config, "push", ...upstream, ...lease, target.name, `${expected}:${ref}`], cwd);
    }
    const remoteSha = await this.readRemoteHead(input.branch, target, cwd);
    if (!remoteSha) throw new DomainError("EFFECT_UNKNOWN", `Remote branch not found: ${input.branch}`);
    if (remoteSha !== expected) throw new DomainError("HEAD_CHANGED", "Remote branch does not carry the reviewed commit");
    return { headSha: remoteSha };
  }

  async remoteHead(branch: string, cwd?: string, remoteUrl?: string): Promise<string> {
    const sha = await this.readRemoteHead(branch, await this.remoteTarget(cwd, remoteUrl), cwd);
    if (!sha) throw new DomainError("EFFECT_UNKNOWN", `Remote branch not found: ${branch}`);
    return sha;
  }

  private async remoteTarget(cwd?: string, remoteUrl?: string): Promise<GitRemoteTarget> {
    if (!remoteUrl) return { name: this.remote, config: [] };
    const effectiveUrl = await this.git(["ls-remote", "--get-url", remoteUrl], cwd);
    if (effectiveUrl !== remoteUrl) {
      throw new DomainError("EFFECT_UNKNOWN", "Git URL rewriting changed the pinned delivery remote");
    }
    const name = `goal-agent-delivery-${randomUUID()}`;
    const alias = `goal-agent-delivery:${name}`;
    const config = [
      "-c", `remote.${name}.url=${alias}`,
      "-c", `remote.${name}.pushurl=${alias}`,
      "-c", `url.${remoteUrl}.insteadOf=${alias}`,
    ];
    return { name, config };
  }

  private async readRemoteHead(branch: string, target: GitRemoteTarget, cwd?: string): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const output = await this.git([...target.config, "ls-remote", target.name, ref], cwd);
    if (!output) return null;
    const [sha, observedRef] = output.split(/\s+/);
    if (!/^[a-f0-9]{40}$/i.test(sha) || observedRef !== ref || output.includes("\n")) {
      throw new DomainError("EFFECT_UNKNOWN", `Could not verify the remote ref ${ref}`);
    }
    return sha;
  }
}

/**
 * Rejects a diff that leaves the goal's path boundaries. Applied to the final diff, so a
 * change an agent committed itself is judged like every other delivered path.
 */
export function assertWithinBoundaries(goal: GoalRecord, paths: string[]): void {
  for (const path of paths) {
    if (goal.boundaries.forbidPaths.some((rule) => pathMatches(path, rule))) throw new DomainError("BOUNDARY_VIOLATION", `Forbidden path in diff: ${path}`);
    if (goal.boundaries.allowPaths.length && !goal.boundaries.allowPaths.some((rule) => pathMatches(path, rule))) throw new DomainError("BOUNDARY_VIOLATION", `Path outside allowed boundary: ${path}`);
  }
}

export function pathMatches(path: string, rule: string): boolean {
  if (!rule) return false;
  if (rule.endsWith("/**")) return path.startsWith(rule.slice(0, -2));
  if (rule.includes("*")) return new RegExp(`^${rule.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(path);
  return path === rule || path.startsWith(`${rule}/`);
}

export type CreatePrInput = { workspace: ProjectConfig; goal: GoalRecord; run: WorkflowRun; evidence: EvidenceRecord[]; branch: string; headSha: string; beforeWrite?: () => Promise<void> };
export type MergeInput = { workspace: ProjectConfig; prNumber: number; reviewedSha: string; remoteHeadSha: string; mergeMethod?: ProjectConfig["mergeMethod"]; beforeWrite?: () => Promise<void> };

/** What the CI checks of a pull request currently mean for the delivery. */
export type CheckOutcome = "passed" | "pending" | "failed";
export type ChecksResult = { outcome: CheckOutcome; passed: boolean; checks: Array<{ name: string; status: string }> };
export type PullRequestSummary = { number: number; url?: string; state: string; headSha?: string };
export type PullRequestTarget = { branch?: string; base?: string };
export type CheckInput = { workspace: ProjectConfig; prNumber: number; headSha: string; branch?: string };

export function formatPullRequestBody({ goal, evidence }: CreatePrInput): string {
  const rows = evidence.map((item) => `| ${item.label} | ${item.status} | ${item.observedSha ?? "—"} | ${item.reason ?? item.summary} |`).join("\n");
  return `## Goal ${goal.id}\nSpec: ${goal.specHash}\nRevision: ${goal.specRevision}\nRisk: ${goal.riskLevel}\n\n## Acceptance evidence\n| Check | Status | HEAD | Details |\n|---|---|---|---|\n${rows}\n\nRequired checks not run are explicitly listed and block automatic merge.`;
}

const PASSING_CHECK_STATES = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILING_CHECK_STATES = new Set(["FAILURE", "FAILED", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);

/**
 * GitHub delivery. Every call names the `gh` executable explicitly.
 */
export class GitHubDelivery {
  private slugs = new Map<string, string | null>();
  constructor(private options: { command?: CommandRunner; git?: CommandRunner; cwd?: string; repoPath?: string; repoSlug?: string; remote?: string; baseBranch?: string } = {}) {}
  private runner(): CommandRunner { return this.options.command ?? runCommand; }
  private gitRunner(): CommandRunner { return this.options.git ?? runCommand; }
  private get remote(): string { return this.options.remote ?? "origin"; }
  private async gh(argv: string[], cwd?: string): Promise<CommandResult> {
    return execute(this.runner(), [GH_EXECUTABLE, ...argv], { cwd: cwd ?? this.options.cwd }, GH_EXECUTABLE);
  }

  /**
   * `gh` addresses a repository as `owner/repo`, and it must be the repository the delivery
   * pushes to. The identity is therefore read from the very remote the push uses, never from a
   * local path and never from another remote `gh` may prefer on its own.
 */
  private async repoArgs(repoPath?: string): Promise<string[]> {
    if (this.options.repoSlug) return ["--repo", this.options.repoSlug];
    const path = repoPath ?? this.options.repoPath ?? this.options.cwd;
    if (!path) return [];
    return ["--repo", await this.repoSlug(path)];
  }

  private async repoSlug(repoPath: string): Promise<string> {
    const cached = this.slugs.get(repoPath);
    if (cached) return cached;
    const result = await execute(this.gitRunner(), [GIT_EXECUTABLE, "remote", "get-url", this.remote], { cwd: repoPath }, GIT_EXECUTABLE);
    if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", `No ${this.remote} remote to deliver to`);
    const repository = parseRemoteRepository(result.stdout.trim());
    if (!repository) throw new DomainError("EFFECT_UNKNOWN", `The ${this.remote} remote does not name a repository`);
    if (repository.host !== GITHUB_HOST) throw new DomainError("EFFECT_UNKNOWN", `gh cannot deliver to ${repository.host}; only ${GITHUB_HOST} repositories are supported`);
    const slug = `${repository.owner}/${repository.repo}`;
    this.slugs.set(repoPath, slug);
    return slug;
  }

  async createPr(input: CreatePrInput): Promise<{ number: number; url: string; headSha: string }> {
    const body = formatPullRequestBody(input);
    const repo = await this.repoArgs(input.workspace.repoPath);
    // A pull request for this branch may already exist — the process may have died between
    // opening it and recording it. The existing one is reused when it carries the reviewed
    // commit, and refused when it carries another one. Nothing is opened twice.
    const existing = await this.findPr({ workspace: input.workspace, branch: input.branch });
    const match = existing.find((candidate) => candidate.headSha === input.headSha);
    if (existing.length && !match) throw new DomainError("HEAD_CHANGED", `An existing pull request carries another commit than the reviewed ${input.headSha}`);
    if (match) return { number: match.number, url: match.url ?? "", headSha: input.headSha };
    await input.beforeWrite?.();
    const result = await this.gh(["pr", "create", ...repo, "--base", input.workspace.baseBranch, "--head", input.branch, "--title", input.goal.spec?.title ?? input.goal.id, "--body", body], input.workspace.repoPath);
    if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr || "gh pr create failed");
    const url = result.stdout.trim().split("\n").at(-1) ?? "";
    const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
    if (!number) throw new DomainError("EFFECT_UNKNOWN", "PR created but URL could not be confirmed");
    // The pull request that was opened has to carry the reviewed commit. A pull request that
    // points anywhere else is never recorded as this Goal's delivery.
    const opened = await this.inspectPr(number, input.workspace.repoPath);
    if (!opened.exists) throw new DomainError("EFFECT_UNKNOWN", "PR created but could not be read back");
    if (opened.headSha !== input.headSha) throw new DomainError("HEAD_CHANGED", `The pull request carries ${opened.headSha ?? "an unknown commit"}, not the reviewed ${input.headSha}`);
    return { number, url, headSha: input.headSha };
  }

  /**
   * The pull requests that exist for a head branch. This is how a pull request is found again
   * after a crash: by the branch it was opened from, never by opening another one.
   */
  async findPr(input: { workspace?: ProjectConfig; branch: string; base?: string; repoPath?: string }): Promise<PullRequestSummary[]> {
    const repoPath = input.repoPath ?? input.workspace?.repoPath ?? this.options.repoPath ?? this.options.cwd;
    const base = input.base ?? input.workspace?.baseBranch ?? this.options.baseBranch;
    const repo = await this.repoArgs(repoPath);
    const result = await this.gh(["pr", "list", "--head", input.branch, "--state", "all", "--json", "number,url,state,headRefOid", ...repo, ...(base ? ["--base", base] : [])], repoPath);
    if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr || "gh pr list failed");
    return parsePullRequestList(result.stdout);
  }

  /**
   * Reads the state of the required checks.
   *
   * Checks that are still queued are reported as `pending` so the delivery can be retried
   * later on the same pull request; only a check that actually failed is reported as
   * `failed`. A `gh` that cannot answer is `pending` as well — never a failure.
   */
  async waitForChecks(input: CheckInput): Promise<ChecksResult> {
    const repo = await this.repoArgs(input.workspace.repoPath);
    const result = await this.gh(["pr", "checks", String(input.prNumber), ...repo, "--json", "name,state"], input.workspace.repoPath);
    const parsed = parseCheckStates(result.stdout);
    if (!parsed) return { outcome: "pending", passed: false, checks: [{ name: "gh", status: result.stderr.trim() || `gh pr checks exited ${result.exitCode}` }] };
    const checks = parsed.map((check) => ({ name: check.name, status: check.state }));
    if (!checks.length) {
      // `gh` reports "no checks reported" while the checks of a fresh pull request have not
      // registered yet. That is a queue, not a pass: the delivery waits for them.
      return { outcome: "pending", passed: false, checks: [] };
    }
    if (checks.some((check) => FAILING_CHECK_STATES.has(check.status.toUpperCase()))) return { outcome: "failed", passed: false, checks };
    // `gh` that answered with an error never reports a pass, whatever its output looks like.
    if (result.exitCode !== 0) return { outcome: "pending", passed: false, checks };
    if (checks.every((check) => PASSING_CHECK_STATES.has(check.status.toUpperCase()))) return { outcome: "passed", passed: true, checks };
    return { outcome: "pending", passed: false, checks };
  }

  async inspectPr(prNumber: number, repoPath?: string): Promise<{ exists: boolean; state: string; headSha?: string; mergedSha?: string; mergedAt?: string }> {
    const path = repoPath ?? this.options.repoPath ?? this.options.cwd;
    const repo = await this.repoArgs(path);
    const result = await this.gh(["pr", "view", String(prNumber), ...repo, "--json", "state,headRefOid,mergeCommit,mergedAt"], path);
    if (result.exitCode !== 0) return { exists: false, state: "UNKNOWN" };
    const value = JSON.parse(result.stdout) as { state: string; headRefOid?: string; mergeCommit?: { oid?: string }; mergedAt?: string };
    return { exists: true, state: value.state, headSha: value.headRefOid, mergedSha: value.mergeCommit?.oid, mergedAt: value.mergedAt ?? undefined };
  }

  async merge(input: MergeInput): Promise<{ mergedSha: string; mergedAt: string }> {
    if (input.reviewedSha !== input.remoteHeadSha) throw new DomainError("HEAD_CHANGED", "Reviewed head changed; re-verify and re-review required");
    const repo = await this.repoArgs(input.workspace.repoPath);
    await input.beforeWrite?.();
    const result = await this.gh(["pr", "merge", String(input.prNumber), ...repo, "--match-head-commit", input.reviewedSha, `--${input.mergeMethod ?? input.workspace.mergeMethod}`], input.workspace.repoPath);
    if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr || "gh pr merge failed");
    const confirmation = await this.gh(["pr", "view", String(input.prNumber), ...repo, "--json", "state,mergeCommit,mergedAt"], input.workspace.repoPath);
    if (confirmation.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", "Merge sent but remote confirmation unavailable");
    const value = JSON.parse(confirmation.stdout) as { state: string; mergeCommit?: { oid?: string }; mergedAt?: string };
    if (value.state !== "MERGED" || !value.mergeCommit?.oid) throw new DomainError("EFFECT_UNKNOWN", "Merge not confirmed remotely");
    return { mergedSha: value.mergeCommit.oid, mergedAt: value.mergedAt ?? new Date().toISOString() };
  }
}

/** The only host `gh` addresses without an extra configuration. */
export const GITHUB_HOST = "github.com";

export type RemoteRepository = { host: string; owner: string; repo: string };

/** Reads the repository a Git remote names, or null when the remote does not name one. */
export function parseRemoteRepository(remoteUrl: string): RemoteRepository | null {
  const url = remoteUrl.trim();
  if (!url) return null;
  const scp = url.match(/^[^/]+@([^:]+):(.+)$/);
  if (scp) return splitRepositoryPath(scp[1], scp[2]);
  const uri = url.match(/^(?:ssh|https?|git):\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/);
  if (uri) return splitRepositoryPath(uri[1], uri[2]);
  return null;
}

function splitRepositoryPath(host: string, path: string): RemoteRepository | null {
  const parts = path.replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const repo = parts.pop() as string;
  return { host, owner: parts.join("/"), repo };
}

/** Reads the check list `gh pr checks --json name,state` prints, or null when it printed nothing usable. */
export function parseCheckStates(stdout: string): Array<{ name: string; state: string }> | null {
  const text = stdout.trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const checks: Array<{ name: string; state: string }> = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") return null;
    const { name, state } = entry as { name?: unknown; state?: unknown };
    if (typeof name !== "string" || typeof state !== "string") return null;
    checks.push({ name, state });
  }
  return checks;
}

/** Reads the pull request list `gh pr list --json number,url,state,headRefOid` prints. */
export function parsePullRequestList(stdout: string): PullRequestSummary[] {
  const text = stdout.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DomainError("EFFECT_UNKNOWN", "gh pr list did not print a readable list");
  }
  if (!Array.isArray(parsed)) throw new DomainError("EFFECT_UNKNOWN", "gh pr list did not print a list");
  const prs: PullRequestSummary[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") throw new DomainError("EFFECT_UNKNOWN", "gh pr list printed a malformed pull request");
    const { number, url, state, headRefOid } = entry as { number?: unknown; url?: unknown; state?: unknown; headRefOid?: unknown };
    if (typeof number !== "number" || typeof state !== "string") throw new DomainError("EFFECT_UNKNOWN", "gh pr list printed a pull request without a number");
    prs.push({ number, url: typeof url === "string" ? url : undefined, state, headSha: typeof headRefOid === "string" ? headRefOid : undefined });
  }
  return prs;
}
