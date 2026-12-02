import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { WorkspaceConfig } from "../../shared/workspace";
import { DomainError } from "../errors";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";

export type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;

export class GitDelivery {
  constructor(private options: { cwd: string; command?: CommandRunner }) {}
  private command(argv: string[], cwd?: string) {
    return (this.options.command ?? runCommand)(argv, { cwd: cwd ?? this.options.cwd });
  }
  private async git(argv: string[], cwd?: string): Promise<string> {
    const result = await this.command(argv, cwd);
    if (result.exitCode !== 0) throw new DomainError("VERIFICATION_FAILED", result.stderr || `git ${argv[0]} failed`);
    return result.stdout.trim();
  }

  async prepareBranch(input: { goal: GoalRecord; run: WorkflowRun; changedPaths: string[]; message: string }): Promise<{ branch: string; headSha: string }> {
    for (const path of input.changedPaths) {
      if (input.goal.boundaries.forbidPaths.some((rule) => pathMatches(path, rule))) throw new DomainError("BOUNDARY_VIOLATION", `Forbidden path in diff: ${path}`);
      if (input.goal.boundaries.allowPaths.length && !input.goal.boundaries.allowPaths.some((rule) => pathMatches(path, rule))) throw new DomainError("BOUNDARY_VIOLATION", `Path outside allowed boundary: ${path}`);
    }
    const branch = `goal/${input.goal.id}`;
    const cwd = input.run.worktreePath ?? this.options.cwd;
    await this.git(["add", "--", ...input.changedPaths], cwd);
    await this.git(["commit", "-m", input.message], cwd);
    return { branch, headSha: await this.git(["rev-parse", "HEAD"], cwd) };
  }

  async push(input: { goal: GoalRecord; run: WorkflowRun; branch: string }): Promise<{ headSha: string }> {
    const cwd = input.run.worktreePath ?? this.options.cwd;
    await this.git(["push", "--set-upstream", "origin", input.branch], cwd);
    const headSha = await this.git(["ls-remote", "origin", `refs/heads/${input.branch}`], cwd);
    const sha = headSha.split(/\s+/)[0];
    if (!/^[a-f0-9]{40}$/i.test(sha ?? "")) throw new DomainError("EFFECT_UNKNOWN", "Could not confirm remote branch SHA");
    return { headSha: sha };
  }

  async remoteHead(branch: string, cwd?: string): Promise<string> {
    const sha = (await this.git(["ls-remote", "origin", `refs/heads/${branch}`], cwd)).split(/\s+/)[0];
    if (!/^[a-f0-9]{40}$/i.test(sha ?? "")) throw new DomainError("EFFECT_UNKNOWN", `Remote branch not found: ${branch}`);
    return sha;
  }

  async changedPaths(baseSha: string, cwd?: string): Promise<string[]> {
    const output = await this.git(["diff", "--name-only", baseSha, "HEAD"], cwd);
    return output ? output.split("\n") : [];
  }
}

export function pathMatches(path: string, rule: string): boolean {
  if (!rule) return false;
  if (rule.endsWith("/**")) return path.startsWith(rule.slice(0, -2));
  if (rule.includes("*")) return new RegExp(`^${rule.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(path);
  return path === rule || path.startsWith(`${rule}/`);
}

export type CreatePrInput = { workspace: WorkspaceConfig; goal: GoalRecord; run: WorkflowRun; evidence: EvidenceRecord[]; branch: string; headSha: string };
export type MergeInput = { workspace: WorkspaceConfig; prNumber: number; reviewedSha: string; remoteHeadSha: string; mergeMethod?: WorkspaceConfig["mergeMethod"] };

export class GitHubDelivery {
  constructor(private options: { command?: CommandRunner } = {}) {}
  private command = (this.options.command ?? runCommand).bind(this);

  async createPr(input: CreatePrInput): Promise<{ number: number; url: string; headSha: string }> {
    const evidence = input.evidence.map((item) => `| ${item.label} | ${item.status} | ${item.observedSha ?? "—"} | ${item.reason ?? item.summary} |`).join("\n");
    const body = `## Goal ${input.goal.id}\nSpec: ${input.goal.specHash}\nRevision: ${input.goal.specRevision}\nRisk: ${input.goal.riskLevel}\n\n## Acceptance evidence\n| Check | Status | HEAD | Details |\n|---|---|---|---|\n${evidence}\n\nRequired checks not run are explicitly listed and block automatic merge.`;
    const result = await this.command(["pr", "create", "--repo", input.workspace.repoPath, "--base", input.workspace.baseBranch, "--head", input.branch, "--title", input.goal.spec?.title ?? input.goal.id, "--body", body]);
    if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr);
    const url = result.stdout.trim().split("\n").at(-1) ?? "";
    const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
    if (!number) throw new DomainError("EFFECT_UNKNOWN", "PR created but URL could not be confirmed");
    return { number, url, headSha: input.headSha };
  }

  async waitForChecks(input: { workspace: WorkspaceConfig; prNumber: number; headSha: string }): Promise<{ passed: boolean; checks: Array<{ name: string; status: string }> }> {
    const result = await this.command(["pr", "checks", String(input.prNumber), "--repo", input.workspace.repoPath, "--json", "name,state"]);
    if (result.exitCode !== 0) return { passed: false, checks: [{ name: "gh", status: result.stderr || "unavailable" }] };
    const checks = JSON.parse(result.stdout) as Array<{ name: string; state: string }>;
    return { passed: checks.every((check) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.state.toUpperCase())), checks: checks.map((check) => ({ name: check.name, status: check.state })) };
  }

  async inspectPr(prNumber: number): Promise<{ exists: boolean; state: string; mergedSha?: string; mergedAt?: string }> {
    const result = await this.command(["pr", "view", String(prNumber), "--json", "state,mergeCommit,mergedAt"]);
    if (result.exitCode !== 0) return { exists: false, state: "UNKNOWN" };
    const value = JSON.parse(result.stdout) as { state: string; mergeCommit?: { oid?: string }; mergedAt?: string };
    return { exists: true, state: value.state, mergedSha: value.mergeCommit?.oid, mergedAt: value.mergedAt ?? undefined };
  }

  async merge(input: MergeInput): Promise<{ mergedSha: string; mergedAt: string }> {
    if (input.reviewedSha !== input.remoteHeadSha) throw new DomainError("HEAD_CHANGED", "Reviewed head changed; re-verify and re-review required");
    const result = await this.command(["pr", "merge", String(input.prNumber), "--repo", input.workspace.repoPath, "--match-head-commit", input.reviewedSha, `--${input.mergeMethod ?? input.workspace.mergeMethod}`]);
    if (result.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", result.stderr);
    const confirmation = await this.command(["pr", "view", String(input.prNumber), "--repo", input.workspace.repoPath, "--json", "state,mergeCommit,mergedAt"]);
    if (confirmation.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", "Merge sent but remote confirmation unavailable");
    const value = JSON.parse(confirmation.stdout) as { state: string; mergeCommit?: { oid?: string }; mergedAt?: string };
    if (value.state !== "MERGED" || !value.mergeCommit?.oid) throw new DomainError("EFFECT_UNKNOWN", "Merge not confirmed remotely");
    return { mergedSha: value.mergeCommit.oid, mergedAt: value.mergedAt ?? new Date().toISOString() };
  }
}
