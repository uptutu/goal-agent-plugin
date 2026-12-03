import { runCommand, type CommandOptions, type CommandResult } from "../security/command";
import { DomainError } from "../errors";

type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;

async function readCommit(repoPath: string, ref: string, command: CommandRunner): Promise<string | null> {
  const result = await command(["git", "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repoPath });
  return result.exitCode === 0 && /^[a-f0-9]{40,64}$/.test(result.stdout.trim()) ? result.stdout.trim() : null;
}

export async function readBaseCommit(repoPath: string, branch: string, command: CommandRunner = runCommand): Promise<string | null> {
  const name = branch.trim();
  if (!name || name === "HEAD" || name.endsWith("/HEAD")) return null;
  const refs = name.startsWith("refs/heads/") || name.startsWith("refs/remotes/")
    ? [name]
    : name.startsWith("refs/") ? []
      : name.startsWith("origin/") ? [`refs/remotes/${name}`]
        : [`refs/heads/${name}`, `refs/remotes/origin/${name}`];
  for (const ref of refs) {
    const valid = await command(["git", "check-ref-format", ref], { cwd: repoPath });
    if (valid.exitCode !== 0) continue;
    const sha = await readCommit(repoPath, ref, command);
    if (sha) return sha;
  }
  return null;
}

export async function readHeadCommit(repoPath: string, command: CommandRunner = runCommand): Promise<string | null> {
  return readCommit(repoPath, "HEAD", command);
}

export async function detectBaseBranch(repoPath: string, preferred: string): Promise<string | null> {
  try {
    if (await readBaseCommit(repoPath, preferred)) return preferred;
    const remote = await runCommand(["git", "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: repoPath });
    const remoteBranch = remote.exitCode === 0 ? remote.stdout.trim().replace(/^refs\/remotes\/origin\//, "") : "";
    if (remoteBranch && await readBaseCommit(repoPath, remoteBranch)) return remoteBranch;
    for (const branch of ["main", "master"]) {
      if (await readBaseCommit(repoPath, branch)) return branch;
    }
    const branches = await runCommand(["git", "for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"], { cwd: repoPath });
    const names = branches.stdout.trim().split("\n").filter(Boolean);
    if (branches.exitCode === 0 && names.length === 1 && await readBaseCommit(repoPath, `refs/heads/${names[0]}`)) return names[0];
    return null;
  } catch {
    return null;
  }
}

export async function requireBaseCommit(repoPath: string, branch: string, command: CommandRunner = runCommand): Promise<string> {
  const sha = await readBaseCommit(repoPath, branch, command);
  if (sha) return sha;
  const repository = await command(["git", "rev-parse", "--is-inside-work-tree"], { cwd: repoPath });
  if (repository.exitCode !== 0 || repository.stdout.trim() !== "true") {
    throw new DomainError("INVALID_INPUT", "Execution requires a Git working repository; this project directory is not a Git repository");
  }
  const head = await readHeadCommit(repoPath, command);
  const refs = await command(["git", "for-each-ref", "--format=%(objectname)", "refs/heads/", "refs/remotes/"], { cwd: repoPath });
  if (!head && refs.exitCode === 0 && !refs.stdout.trim()) {
    throw new DomainError("INVALID_INPUT", "The Git repository has no commits; create an initial commit before initializing the project workflow");
  }
  throw new DomainError("INVALID_INPUT", `Project base branch is unavailable: ${branch}. Restore the bound branch or explicitly rebind the project; an existing baseline will not be replaced`);
}
