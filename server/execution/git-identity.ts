import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";

type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;

async function git(cwd: string, args: string[], command: CommandRunner): Promise<CommandResult> {
  return command(["git", ...args], { cwd, timeoutMs: 10_000, exactStdout: true });
}

function requireSuccess(result: CommandResult, description: string): string {
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(`Unable to ${description}: ${result.stderr || `git exited ${result.exitCode}`}`);
  }
  return result.stdout.trim();
}

async function gitDirectory(cwd: string, command: CommandRunner): Promise<string> {
  const result = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"], command);
  return requireSuccess(result, "locate the worktree Git directory");
}

async function hasManagedMarker(path: string): Promise<boolean> {
  try {
    let section = "";
    for (const line of (await readFile(path, "utf8")).split(/\r?\n/)) {
      const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (header) {
        section = header[1]!.toLowerCase();
        continue;
      }
      if (section === "goalagent" && /^\s*managedIdentity\s*=\s*true\s*$/i.test(line)) return true;
    }
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeManagedIdentityFile(
  path: string,
  name: string,
  email: string,
  command: CommandRunner,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  let existing = false;
  let mode: number | undefined;
  try {
    mode = (await stat(path)).mode;
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing && !(await hasManagedMarker(path))) {
    throw new Error("The worktree identity file exists but is not managed by Goal Agent");
  }

  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    if (existing) await copyFile(path, temporaryPath);
    const write = async (key: string, value: string) => {
      const result = await command(
        ["git", "config", "--file", temporaryPath, "--replace-all", key, value],
        { timeoutMs: 10_000 },
      );
      requireSuccess(result, `write ${key} to the worktree identity file`);
    };
    if (mode !== undefined) await chmod(temporaryPath, mode);
    await write("user.name", name);
    await write("user.email", email);
    await write("goalAgent.managedIdentity", "true");
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function identitySlug(provider: string): string {
  const slug = provider.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  return slug || "agent";
}

async function addScopedInclude(
  worktreePath: string,
  gitDir: string,
  identityPath: string,
  command: CommandRunner,
): Promise<void> {
  const key = `includeIf.gitdir:${gitDir}.path`;
  const existing = await git(worktreePath, ["config", "--local", "--get-all", key], command);
  if (existing.exitCode === 0) {
    const configuredPaths = existing.stdout.trim().split("\n");
    if (configuredPaths.some((path) => path !== identityPath)) {
      throw new Error("A Git identity include already exists for this worktree and is not managed by Goal Agent");
    }
    return;
  }
  if (existing.exitCode !== 1) requireSuccess(existing, "inspect the worktree identity include");

  const added = await git(worktreePath, ["config", "--local", "--replace-all", key, identityPath], command);
  requireSuccess(added, "add the worktree-scoped identity include");
}

export async function configureAgentCommitIdentity(
  worktreePath: string,
  provider: string,
  command: CommandRunner = runCommand,
): Promise<void> {
  const gitDir = await gitDirectory(worktreePath, command);
  const identityPath = join(gitDir, "goal-agent-identity");
  await writeManagedIdentityFile(
    identityPath,
    `Goal Agent (${provider})`,
    `goal-agent+${identitySlug(provider)}@localhost`,
    command,
  );
  await addScopedInclude(worktreePath, gitDir, identityPath, command);
}
