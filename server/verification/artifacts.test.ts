import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRequiredArtifacts } from "./artifacts";

async function worktree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goal-artifacts-"));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "proof.md"), "proof", "utf8");
  return root;
}

describe("checkRequiredArtifacts", () => {
  it("accepts artifacts that exist inside the worktree", async () => {
    const root = await worktree();
    await expect(checkRequiredArtifacts(root, ["docs/proof.md"])).resolves.toEqual({ ok: true, artifacts: ["docs/proof.md"] });
  });

  it("rejects a missing artifact instead of passing it", async () => {
    const root = await worktree();
    const result = await checkRequiredArtifacts(root, ["docs/missing.md"]);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/missing/i);
  });

  it("rejects a relative path that escapes the worktree", async () => {
    const root = await worktree();
    const result = await checkRequiredArtifacts(root, ["../outside.md"]);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/escapes the worktree/i);
  });

  it("rejects an absolute path outside the worktree", async () => {
    const root = await worktree();
    const result = await checkRequiredArtifacts(root, ["/etc/hostname"]);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/escapes the worktree/i);
  });

  it("rejects a symlink that points outside the worktree", async () => {
    const root = await worktree();
    const outside = await mkdtemp(join(tmpdir(), "goal-outside-"));
    await writeFile(join(outside, "secret.txt"), "secret", "utf8");
    await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
    const result = await checkRequiredArtifacts(root, ["link.txt"]);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/escapes the worktree/i);
  });

  it("treats the worktree root itself as an invalid artifact", async () => {
    const root = await worktree();
    const result = await checkRequiredArtifacts(root, ["."]);
    expect(result.ok).toBe(false);
  });
});
