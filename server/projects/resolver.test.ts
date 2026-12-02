import { describe, expect, it, vi } from "vitest";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PaseoApi, PaseoWorkspace } from "../paseo-types";
import { projectScope } from "../../shared/project";
import { PaseoProjectResolver } from "./resolver";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, access: vi.fn(original.access) };
});

function ws(overrides: Partial<PaseoWorkspace> = {}): PaseoWorkspace {
  return {
    id: "wks_a",
    projectId: "proj_a",
    projectDisplayName: "My Project",
    projectRootPath: tmpdir(),
    workspaceDirectory: "/repo/ws_a",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "wks_a",
    archivingAt: null,
    status: "done",
    gitRuntime: { currentBranch: "feature/whatever" },
    ...overrides,
  } as unknown as PaseoWorkspace;
}

function project(overrides: Record<string, unknown> = {}) {
  return {
    projectId: "proj_a",
    projectDisplayName: "My Project",
    projectRootPath: tmpdir(),
    projectKind: "git",
    ...overrides,
  };
}

function paseoWith(projects: unknown[], workspaces: unknown[][] = [[]]) {
  const list = vi.fn();
  for (const page of workspaces) list.mockResolvedValueOnce({ entries: page, pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
  return {
    projects: { list: vi.fn().mockResolvedValue({ projects }) },
    workspaces: { list },
  } as unknown as PaseoApi;
}

describe("PaseoProjectResolver", () => {
  it("lists one row per Project, not one row per session", async () => {
    const paseo = paseoWith(
      [project(), project({ projectId: "proj_b", projectDisplayName: "Second", projectRootPath: "/repo-b" })],
      [[ws(), ws({ id: "wks_b", projectId: "proj_a" }), ws({ id: "wks_c", projectId: "proj_b" })]],
    );
    const result = await new PaseoProjectResolver({ paseo }).list();
    expect(result.map((summary) => summary.scope)).toEqual([projectScope("proj_a"), projectScope("proj_b")]);
    expect(result.map((summary) => summary.workspaceCount)).toEqual([2, 1]);
    expect(result.map((summary) => summary.activeWorkspaces)).toEqual([2, 1]);
  });

  it("lists a Project that has no live session at all", async () => {
    const paseo = paseoWith([project()], [[]]);
    const result = await new PaseoProjectResolver({ paseo }).list();
    expect(result).toHaveLength(1);
    expect(result[0].scope).toBe(projectScope("proj_a"));
    expect(result[0].status).toBe("active");
    expect(result[0].workspaceCount).toBe(0);
  });

  it("keeps a Project available when its sessions are all archiving", async () => {
    const paseo = paseoWith([project()], [[ws({ archivingAt: "2026-12-02T00:00:00.000Z" })]]);
    const result = await new PaseoProjectResolver({ paseo }).list();
    expect(result[0].status).toBe("active");
    expect(result[0].available).toBe(true);
  });

  it("keeps host Projects visible when session counting fails", async () => {
    const paseo = {
      projects: { list: vi.fn().mockResolvedValue({ projects: [project()] }) },
      workspaces: { list: vi.fn().mockRejectedValue(new Error("offline")) },
    } as unknown as PaseoApi;
    const [summary] = await new PaseoProjectResolver({ paseo }).list();
    expect(summary.projectId).toBe("proj_a");
    expect(summary.status).toBe("active");
    expect(summary.workspaceCount).toBe(0);
  });

  it("reads the host project registry in one call, because it is not paged", async () => {
    const paseo = paseoWith([project()], [[]]);
    await new PaseoProjectResolver({ paseo }).list();
    expect((paseo.projects.list as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("pages the Workspace listing to count sessions across every page", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ entries: [ws()], pageInfo: { nextCursor: "c2", prevCursor: null, hasMore: true } })
      .mockResolvedValueOnce({ entries: [ws({ id: "wks_b" })], pageInfo: { nextCursor: null, prevCursor: "c2", hasMore: false } });
    const paseo = { projects: { list: vi.fn().mockResolvedValue({ projects: [project()] }) }, workspaces: { list } } as unknown as PaseoApi;
    const result = await new PaseoProjectResolver({ paseo }).list();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0][0]).toMatchObject({ includeBackground: false, page: { limit: expect.any(Number) } });
    expect(list.mock.calls[1][0]).toMatchObject({ includeBackground: false, page: { limit: expect.any(Number), cursor: "c2" } });
    expect(result[0].workspaceCount).toBe(2);
  });

  it("uses the trusted default branch, never a session's current branch", async () => {
    const paseo = paseoWith([project()], [[ws({ gitRuntime: { currentBranch: "feature/whatever" } })]]);
    const [summary] = await new PaseoProjectResolver({ paseo, defaultBranch: "trunk" }).list();
    expect(summary.branch).toBe("trunk");
    expect(summary.branch).not.toBe("feature/whatever");
  });

  it("takes the project root from the host registry, never from a session directory", async () => {
    const paseo = paseoWith([project()], [[ws({ workspaceDirectory: "/repo/session-copy" })]]);
    const [summary] = await new PaseoProjectResolver({ paseo }).list();
    expect(summary.directory).toBe(tmpdir());
    expect(summary.directory).not.toBe("/repo/session-copy");
  });

  it("marks a Project without a root path inaccessible", async () => {
    const paseo = paseoWith([project({ projectRootPath: "" })], [[]]);
    const [summary] = await new PaseoProjectResolver({ paseo }).list();
    expect(summary.status).toBe("inaccessible");
    expect(summary.available).toBe(false);
  });

  it("keeps a deleted Project directory readable but unavailable", async () => {
    const root = await filesystem.mkdtemp(join(tmpdir(), "project-deleted-"));
    await filesystem.rm(root, { recursive: true });
    const resolver = new PaseoProjectResolver({ paseo: paseoWith([project({ projectRootPath: root })]) });
    const resolved = await resolver.resolve(projectScope("proj_a"));
    expect(resolved.repoPath).toBe(root);
    expect(resolved.summary).toMatchObject({ status: "inaccessible", available: false });
  });

  it("rejects a regular file as a Project directory", async () => {
    const root = await filesystem.mkdtemp(join(tmpdir(), "project-file-"));
    try {
      const file = join(root, "file");
      await filesystem.writeFile(file, "");
      const [summary] = await new PaseoProjectResolver({ paseo: paseoWith([project({ projectRootPath: file })]) }).list();
      expect(summary).toMatchObject({ status: "inaccessible", available: false });
    } finally {
      await filesystem.rm(root, { recursive: true });
    }
  });

  it("blocks a Project when directory access is denied", async () => {
    const denied = vi.spyOn(filesystem, "access").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      const [summary] = await new PaseoProjectResolver({ paseo: paseoWith([project({ projectRootPath: tmpdir() })]) }).list();
      expect(summary).toMatchObject({ status: "inaccessible", available: false });
      expect(denied).toHaveBeenCalled();
    } finally {
      denied.mockRestore();
    }
  });

  it("resolves a scope and rejects anything that is not a Project scope", async () => {
    const resolver = new PaseoProjectResolver({ paseo: paseoWith([project()], [[]]) });
    const resolved = await resolver.resolve(projectScope("proj_a"));
    expect(resolved.summary.scope).toBe(projectScope("proj_a"));
    expect(resolved.repoPath).toBe(tmpdir());
    await expect(resolver.resolve("wks_a")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("resolves a Project the host no longer lists to a readable but unavailable summary", async () => {
    const resolver = new PaseoProjectResolver({ paseo: paseoWith([], [[]]) });
    const resolved = await resolver.resolve(projectScope("proj_gone"));
    expect(resolved.summary.status).toBe("missing");
    expect(resolved.summary.available).toBe(false);
    expect(resolved.repoPath).toBe("");
  });
});
