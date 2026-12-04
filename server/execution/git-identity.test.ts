import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommand } from "../security/command";
import { configureAgentCommitIdentity } from "./git-identity";

async function git(cwd: string, args: string[]) {
  const result = await runCommand(["git", ...args], { cwd, timeoutMs: 10_000, exactStdout: true });
  if (result.exitCode !== 0) throw new Error(result.stderr || `git exited ${result.exitCode}`);
  return result.stdout.trim();
}

describe("configureAgentCommitIdentity", () => {
  it("sets identity for one worktree without activating other worktree config", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-agent-git-identity-"));
    const repository = join(root, "repository");
    const worktree = join(root, "goal-worktree");
    await mkdir(repository);

    try {
      await git(root, ["init", "-q", repository]);
      await git(repository, ["config", "--local", "user.name", "Repository User"]);
      await git(repository, ["config", "--local", "user.email", "repository@localhost"]);
      await git(repository, ["commit", "--allow-empty", "-m", "initial"]);
      await git(repository, ["worktree", "add", "-q", "-b", "goal/test", worktree]);

      const rootGitDir = await git(repository, ["rev-parse", "--path-format=absolute", "--git-dir"]);
      await writeFile(join(rootGitDir, "config.worktree"), "[user]\n\tname = Existing Worktree User\n");

      await configureAgentCommitIdentity(worktree, "Pi-Deepseek-v4.1-flash");

      expect(await git(worktree, ["config", "--get", "user.name"])).toBe("Goal Agent (Pi-Deepseek-v4.1-flash)");
      expect(await git(worktree, ["config", "--get", "user.email"])).toBe("goal-agent+pi-deepseek-v4-1-flash@localhost");
      expect(await git(repository, ["config", "--get", "user.name"])).toBe("Repository User");
      expect(await git(repository, ["config", "--get", "user.email"])).toBe("repository@localhost");
      const extension = await runCommand(["git", "config", "--local", "--get", "extensions.worktreeConfig"], {
        cwd: repository,
        timeoutMs: 10_000,
        exactStdout: true,
      });
      expect(extension.exitCode).toBe(1);

      await configureAgentCommitIdentity(worktree, "Pi-Deepseek-v4.1-flash");
      expect(await git(worktree, ["config", "--get", "user.name"])).toBe("Goal Agent (Pi-Deepseek-v4.1-flash)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
