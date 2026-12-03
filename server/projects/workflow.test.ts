import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../security/command";
import { hashSpec } from "../goals/lifecycle";

import { ProjectConfigSchema, projectScope } from "../../shared/project";
import {
  buildWorkflowBootstrapInput,
  assertWorkflowBootstrapSpec,
  inspectProjectWorkflow,
  requireWorkflowReady,
  workflowBootstrapSpec,
  workflowBootstrapIncludesBranches,
} from "./workflow";

const roots: string[] = [];
async function repository() {
  const root = await mkdtemp(join(tmpdir(), "project-workflow-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("project workflow", () => {
  it("keeps the previous canonical spec hash valid without granting branch creation", () => {
    const legacy = workflowBootstrapSpec(1);
    const current = workflowBootstrapSpec();
    const legacyGoal = { workflowBootstrap: true, spec: legacy } as never;
    expect(hashSpec(legacy)).toBe("3881739301d947229589e96e552167158c01550d75f3c57689a40c3f68ea4521");
    expect(() => assertWorkflowBootstrapSpec(legacyGoal, legacy)).not.toThrow();
    expect(workflowBootstrapIncludesBranches(legacyGoal)).toBe(false);
    expect(workflowBootstrapIncludesBranches({ workflowBootstrap: true, spec: current } as never)).toBe(true);
    expect(workflowBootstrapIncludesBranches({ workflowBootstrap: false, spec: current } as never)).toBe(false);
    expect(hashSpec(current)).not.toBe(hashSpec(legacy));
  });

  it("distinguishes missing, incomplete and ready projects", async () => {
    const root = await repository();
    expect(await inspectProjectWorkflow(root)).toMatchObject({ status: "missing", missingPaths: ["AGENTS.md", "LESSONS.md", "docs/code-standards.md"] });
    await writeFile(join(root, "AGENTS.md"), "# Existing routing\n");
    expect(await inspectProjectWorkflow(root)).toMatchObject({ status: "incomplete", missingPaths: ["LESSONS.md", "docs/code-standards.md"] });
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "code-standards.md"), "# Existing standards\n");
    await writeFile(join(root, "LESSONS.md"), "<!-- reviewed-through: existing -->\n");
    expect(await inspectProjectWorkflow(root)).toMatchObject({ status: "incomplete", missingPaths: [], missingBranches: ["main", "dev"] });
    for (const args of [
      ["init", "-b", "main"], ["add", "."],
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Workflow"],
      ["branch", "dev"],
    ]) expect((await runCommand(["git", ...args], { cwd: root })).exitCode).toBe(0);
    expect(await inspectProjectWorkflow(root)).toMatchObject({ status: "ready", missingPaths: [] });
  });

  it("treats directories and symlinks as unavailable instead of overwritable files", async () => {
    const root = await repository();
    await mkdir(join(root, "AGENTS.md"));
    expect(await inspectProjectWorkflow(root)).toMatchObject({ status: "unavailable", files: expect.arrayContaining([expect.objectContaining({ path: "AGENTS.md", exists: true, readable: false })]) });
    const other = await repository();
    await writeFile(join(other, "rules.md"), "# Rules\n");
    await symlink(join(other, "rules.md"), join(other, "AGENTS.md"));
    expect(await inspectProjectWorkflow(other)).toMatchObject({ status: "unavailable" });
  });

  it("refuses a symlinked docs parent even when the standards file is missing", async () => {
    const root = await repository();
    const external = await repository();
    await symlink(external, join(root, "docs"));
    expect(await inspectProjectWorkflow(root)).toMatchObject({
      status: "unavailable",
      files: expect.arrayContaining([expect.objectContaining({ path: "docs/code-standards.md", readable: false })]),
    });
  });

  it("reports unreadable files as unavailable", async () => {
    const root = await repository();
    await writeFile(join(root, "AGENTS.md"), "# Rules\n");
    await chmod(join(root, "AGENTS.md"), 0o000);
    try {
      if (process.getuid?.() === 0) return;
      expect(await inspectProjectWorkflow(root)).toMatchObject({ status: "unavailable" });
    } finally {
      await chmod(join(root, "AGENTS.md"), 0o600);
    }
  });

  it("blocks implementation until workflow exists, except for the bounded bootstrap goal", async () => {
    const root = await repository();
    const workspace = ProjectConfigSchema.parse({
      schemaVersion: 3, scope: projectScope("p"), projectId: "p", repoPath: root, kind: "git",
      baseBranch: "main", boundAt: "2026-12-03T00:00:00.000Z", lastSeenAt: "2026-12-03T00:00:00.000Z",
    });
    await expect(requireWorkflowReady(workspace, { workflowBootstrap: false } as never)).rejects.toThrow(/Initialize the project workflow/);
    await expect(requireWorkflowReady(workspace, { workflowBootstrap: true } as never)).resolves.toBeUndefined();
    await mkdir(join(root, "AGENTS.md"));
    await expect(requireWorkflowReady(workspace, { workflowBootstrap: true } as never)).rejects.toThrow(/unreadable workflow files/);
  });

  it("builds an evidence-based bootstrap request with a fixed review contract", async () => {
    const root = await repository();
    await writeFile(join(root, "AGENTS.md"), "# Keep this routing\n");
    const workflow = await inspectProjectWorkflow(root);
    const input = buildWorkflowBootstrapInput(workflow);
    expect(input).toContain("Preserve every existing file");
    expect(input).toContain("reviewed-through watermark");
    expect(input).toContain("never invent commands");
    expect(input).toContain("LESSONS.md, docs/code-standards.md");
    expect(input).toContain("main is stable, dev is development");
    expect(input).toContain("append only a missing minimal branch convention");
    expect(input).toContain("preserve them and report the conflict");
    const spec = workflowBootstrapSpec();
    expect(spec.allowedPaths).toEqual(["AGENTS.md", "CLAUDE.md", "LESSONS.md", "docs/code-standards.md"]);
    expect(spec.acceptanceCriteria).toEqual([expect.objectContaining({ kind: "independent_review", required: true })]);
  });
});
