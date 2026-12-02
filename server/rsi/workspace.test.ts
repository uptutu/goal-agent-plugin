import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommand } from "../security/command";
import { createReadOnlyDirectorySnapshot, createReadOnlySnapshot } from "./workspace";

describe("read-only analysis snapshot", () => {
  it("isolates analysis from the live checkout and preserves uncommitted user work", async () => {
    const repo = await mkdtemp(join(tmpdir(), "rsi-repo-"));
    await runCommand(["git", "init"], { cwd: repo });
    await runCommand(["git", "config", "user.email", "test@example.com"], { cwd: repo });
    await runCommand(["git", "config", "user.name", "Test"], { cwd: repo });
    await writeFile(join(repo, "file.txt"), "committed\n");
    await runCommand(["git", "add", "file.txt"], { cwd: repo });
    await runCommand(["git", "commit", "-m", "init"], { cwd: repo });
    await writeFile(join(repo, "file.txt"), "user work\n");
    const snapshot = await createReadOnlySnapshot(repo, "HEAD");
    expect(snapshot.cwd).not.toBe(repo);
    expect((await runCommand(["cat", "file.txt"], { cwd: snapshot.cwd })).stdout).toContain("committed");
    expect((await runCommand(["cat", "file.txt"], { cwd: repo })).stdout).toContain("user work");
    expect((await runCommand(["touch", "blocked.txt"], { cwd: snapshot.cwd })).exitCode).not.toBe(0);
    await snapshot.cleanup();
  });

  it("seals a non-Git directory snapshot without requiring a baseline or clone", async () => {
    const repo = await mkdtemp(join(tmpdir(), "rsi-directory-"));
    await writeFile(join(repo, "notes.txt"), "read only\n");
    const snapshot = await createReadOnlyDirectorySnapshot(repo);

    expect(snapshot.cwd).not.toBe(repo);
    expect(snapshot.mode).toBe("directory");
    expect((await runCommand(["cat", "notes.txt"], { cwd: snapshot.cwd })).stdout).toContain("read only");
    expect((await runCommand(["touch", "blocked.txt"], { cwd: snapshot.cwd })).exitCode).not.toBe(0);
    expect((await runCommand(["cat", "notes.txt"], { cwd: repo })).stdout).toContain("read only");
    await snapshot.assertOriginalUnchanged();
    await snapshot.cleanup();
  });
});
