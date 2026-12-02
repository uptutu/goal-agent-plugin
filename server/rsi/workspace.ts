import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError } from "../errors";
import { runCommand } from "../security/command";

export type ReadOnlySnapshot = { cwd: string; originalHead: string; originalStatus: string; mode: "git" | "directory"; cleanup: () => Promise<void>; assertOriginalUnchanged: () => Promise<void> };

export async function createReadOnlySnapshot(repoPath: string, ref: string): Promise<ReadOnlySnapshot> {
  const originalHead = (await runCommand(["git", "rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();
  const originalStatus = (await runCommand(["git", "status", "--porcelain"], { cwd: repoPath })).stdout;
  const cwd = await mkdtemp(join(tmpdir(), "goal-rsi-snapshot-"));
  const clone = await runCommand(["git", "clone", "--shared", "--no-hardlinks", repoPath, cwd]);
  if (clone.exitCode !== 0) {
    await rm(cwd, { recursive: true, force: true });
    throw new DomainError("EFFECT_UNKNOWN", clone.stderr || "Could not create analysis snapshot");
  }
  const checkout = await runCommand(["git", "checkout", ref], { cwd });
  const chmod = await runCommand(["chmod", "-R", "a-w", cwd]);
  if (checkout.exitCode !== 0 || chmod.exitCode !== 0) {
    await runCommand(["chmod", "-R", "u+w", cwd]);
    await rm(cwd, { recursive: true, force: true });
    throw new DomainError("EFFECT_UNKNOWN", checkout.stderr || chmod.stderr || "Could not seal analysis snapshot");
  }
  return {
    cwd, originalHead, originalStatus, mode: "git",
    cleanup: async () => { await runCommand(["chmod", "-R", "u+w", cwd]); await rm(cwd, { recursive: true, force: true }); },
    assertOriginalUnchanged: async () => {
      const head = (await runCommand(["git", "rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();
      const status = (await runCommand(["git", "status", "--porcelain"], { cwd: repoPath })).stdout;
      if (head !== originalHead || status !== originalStatus) throw new DomainError("STATE_CORRUPT", "Analysis changed the live checkout; scan blocked");
    },
  };
}

/**
 * Read-only analysis for a non-Git Workspace. Copy the directory instead of cloning it and seal
 * the copy, so no Git baseline is required and the Agent never receives the live directory. Symlinks
 * are dereferenced while copying so they cannot point the Agent back into the mutable original.
 */
export async function createReadOnlyDirectorySnapshot(repoPath: string): Promise<ReadOnlySnapshot> {
  const cwd = await mkdtemp(join(tmpdir(), "goal-rsi-directory-"));
  const cleanup = async () => {
    await runCommand(["chmod", "-R", "u+w", cwd]);
    await rm(cwd, { recursive: true, force: true });
  };
  try {
    await cp(repoPath, cwd, { recursive: true, dereference: true });
    const chmod = await runCommand(["chmod", "-R", "a-w", cwd]);
    if (chmod.exitCode !== 0) throw new DomainError("EFFECT_UNKNOWN", chmod.stderr || "Could not seal analysis snapshot");
    return {
      cwd, originalHead: "", originalStatus: "", mode: "directory", cleanup,
      // The Agent only ever sees the sealed copy; there is no Git checkout to compare.
      assertOriginalUnchanged: async () => undefined,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
