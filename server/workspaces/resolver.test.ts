import { describe, expect, it, vi } from "vitest";
import type { PaseoApi, PaseoWorkspace } from "@getpaseo/client";
import { PaseoWorkspaceResolver } from "./resolver";

function ws(overrides: Partial<PaseoWorkspace> = {}): PaseoWorkspace {
  return {
    id: "wks_a",
    projectId: "project_1",
    projectDisplayName: "My Project",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo/ws_a",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "wks_a",
    archivingAt: null,
    status: "done",
    gitRuntime: { currentBranch: "main" },
    ...overrides,
  } as unknown as PaseoWorkspace;
}

function paseoWith(refreshValue: PaseoWorkspace | null) {
  const refresh = vi.fn().mockResolvedValue(refreshValue);
  const ref = vi.fn().mockReturnValue({ refresh });
  return { workspaces: { list: vi.fn(), ref } } as unknown as PaseoApi;
}

describe("PaseoWorkspaceResolver", () => {
  it("lists every page without background workspaces", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ entries: [ws({ id: "wks_a" })], pageInfo: { nextCursor: "c2", prevCursor: null, hasMore: true } })
      .mockResolvedValueOnce({ entries: [ws({ id: "wks_b" })], pageInfo: { nextCursor: null, prevCursor: "c2", hasMore: false } });
    const resolver = new PaseoWorkspaceResolver({ paseo: { workspaces: { list, ref: vi.fn() } } as unknown as PaseoApi });
    const result = await resolver.list();
    expect(result.map((summary) => summary.workspaceId)).toEqual(["wks_a", "wks_b"]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0][0]).toMatchObject({ includeBackground: false, page: { limit: expect.any(Number) } });
    expect(list.mock.calls[1][0]).toMatchObject({ includeBackground: false, page: { limit: expect.any(Number), cursor: "c2" } });
  });

  it("resolves by exact opaque workspace ID, not client input", async () => {
    const resolver = new PaseoWorkspaceResolver({ paseo: paseoWith(ws({ id: "wks/opaque:id", workspaceDirectory: "/repo/ws" })) });
    const resolved = await resolver.resolve("wks/opaque:id");
    expect(resolved.repoPath).toBe("/repo/ws");
    expect(resolved.repoPath).not.toBe("wks/opaque:id");
    expect(resolved.summary.workspaceId).toBe("wks/opaque:id");
    expect(resolved.summary.directory).toBe("/repo/ws");
  });

  it("marks archived or missing workspaces unavailable", async () => {
    const archived = await new PaseoWorkspaceResolver({ paseo: paseoWith(ws({ archivingAt: "2026-12-01T00:00:00.000Z" })) }).resolve("wks_arch");
    expect(archived.summary.status).toBe("archived");
    expect(archived.summary.available).toBe(false);

    const missing = await new PaseoWorkspaceResolver({ paseo: paseoWith(null) }).resolve("wks_gone");
    expect(missing.summary.status).toBe("missing");
    expect(missing.summary.available).toBe(false);
    expect(missing.repoPath).toBe("");
  });

  it("rejects background workspaces for management selection", async () => {
    const resolver = new PaseoWorkspaceResolver({ paseo: paseoWith(ws({ background: true })) });
    await expect(resolver.resolve("wks_bg")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("keeps available exactly equal to active status", async () => {
    const cases: Array<{ input: PaseoWorkspace | null; status: string }> = [
      { input: ws({ archivingAt: "2026-12-01T00:00:00.000Z" }), status: "archived" },
      { input: null, status: "missing" },
      { input: ws({ workspaceDirectory: undefined }), status: "inaccessible" },
      { input: ws(), status: "active" },
    ];
    for (const { input, status } of cases) {
      const resolver = new PaseoWorkspaceResolver({ paseo: paseoWith(input) });
      const resolved = await resolver.resolve("wks");
      expect(resolved.summary.status).toBe(status);
      expect(resolved.summary.available).toBe(status === "active");
    }
  });
});
