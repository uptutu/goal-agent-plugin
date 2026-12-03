import { DomainError } from "../errors";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";
import { readBaseCommit, requireBaseCommit } from "./base-branch";

type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;
export const WORKFLOW_BRANCHES = ["main", "dev"] as const;
export type WorkflowBranch = { name: "main" | "dev"; sha: string | null };

export async function inspectWorkflowBranches(repoPath: string, command: CommandRunner = runCommand): Promise<WorkflowBranch[]> {
  return Promise.all(WORKFLOW_BRANCHES.map(async name => ({
    name, sha: await readBaseCommit(repoPath, `refs/heads/${name}`, command),
  })));
}

async function createBranch(repoPath: string, name: string, sha: string, command: CommandRunner): Promise<string> {
  const ref = `refs/heads/${name}`;
  const result = await command(["git", "update-ref", "--no-deref", ref, sha, ""], { cwd: repoPath });
  const actual = await readBaseCommit(repoPath, ref, command);
  if (actual && (result.exitCode !== 0 || actual === sha)) return actual;
  throw new DomainError("EFFECT_UNKNOWN", `Could not initialize local branch ${name}: ${result.stderr || "created ref could not be verified"}`);
}

export async function ensureWorkflowBranches(repoPath: string, baseline: string, command: CommandRunner = runCommand, assertMayWrite?: () => Promise<void>, snapshot?: WorkflowBranch[]): Promise<void> {
  const baselineSha = await requireBaseCommit(repoPath, baseline, command);
  for (const name of WORKFLOW_BRANCHES) {
    const expected = snapshot?.find(branch => branch.name === name)?.sha;
    if (snapshot && (!expected || !/^[a-f0-9]{40,64}$/.test(expected))) {
      throw new DomainError("WORKFLOW_NOT_READY", `The persisted initialization snapshot for ${name} is invalid`);
    }
    const existing = await readBaseCommit(repoPath, `refs/heads/${name}`, command);
    if (existing) {
      if (expected && existing !== expected) throw new DomainError("WORKFLOW_NOT_READY", `Local branch ${name} conflicts with its persisted initialization snapshot`);
      continue;
    }
    const origin = expected ? null : await readBaseCommit(repoPath, `refs/remotes/origin/${name}`, command);
    const sha = expected ?? origin ?? (name === "main" ? baselineSha : await requireBaseCommit(repoPath, "refs/heads/main", command));
    await assertMayWrite?.();
    const actual = await createBranch(repoPath, name, sha, command);
    if (expected && actual !== expected) throw new DomainError("WORKFLOW_NOT_READY", `Local branch ${name} changed while its persisted initialization was being applied`);
  }
}
