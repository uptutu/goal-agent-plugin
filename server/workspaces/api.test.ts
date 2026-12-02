import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "./key";
import { WorkspaceRegistry } from "./registry";
import { listWorkspaces, selectWorkspace } from "./api";
import type { ResolvedWorkspace } from "./resolver";
import { WorkspaceDefaultsSchema, WorkspaceSummarySchema, type WorkspaceConfig, type WorkspaceSummary } from "../../shared/workspace";
import { workspaceListRpc, workspaceSelectRpc } from "../../shared/workspace-rpc";

const FIXED = "2026-12-01T00:00:00.000Z";

function summaryFor(id: string, overrides: Record<string, unknown> = {}): WorkspaceSummary {
  return WorkspaceSummarySchema.parse({
    workspaceId: id,
    title: id,
    paseoProjectId: "project_1",
    projectDisplayName: "Project",
    directory: "/repo",
    branch: "main",
    status: "active",
    configured: false,
    paused: false,
    available: true,
    unavailableReason: null,
    ...overrides,
  });
}

function resolved(id: string, overrides: Partial<ResolvedWorkspace> = {}): ResolvedWorkspace {
  return {
    summary: summaryFor(id),
    repoPath: "/repo",
    projectRootPath: "/repo",
    projectKind: "git",
    baseBranch: "main",
    background: false,
    ...overrides,
  };
}

function missingResolved(id: string): ResolvedWorkspace {
  return resolved(id, {
    repoPath: "",
    projectRootPath: "",
    summary: summaryFor(id, { status: "missing", available: false, directory: "", branch: "", unavailableReason: "Workspace not found in Paseo" }),
  });
}

function registryWith(store: StateStore, workspaces: Record<string, ResolvedWorkspace>, clock?: () => string) {
  const resolve = vi.fn(async (id: string) => workspaces[id] ?? missingResolved(id));
  const registry = new WorkspaceRegistry({ store, resolver: { resolve }, defaults: WorkspaceDefaultsSchema.parse({}), ...(clock ? { clock } : {}) });
  return { registry };
}

describe("Workspace API RPCs", () => {
  it("exposes SDK-valid lowercase RPC names", () => {
    for (const rpc of [workspaceListRpc, workspaceSelectRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("merges registry config into resolver summaries for configured/paused", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-api-")));
    const { registry } = registryWith(store, { wks_a: resolved("wks_a"), wks_b: resolved("wks_b") });
    await registry.select("wks_a");
    const keyA = workspaceStateKey("wks_a");
    const cfgA = await store.read<WorkspaceConfig>("workspace-configs", keyA);
    await store.write("workspace-configs", keyA, { ...cfgA!, paused: true });

    const summaries = [summaryFor("wks_a"), summaryFor("wks_b")];
    const resolver = { list: vi.fn().mockResolvedValue(summaries) };
    const { workspaces } = await listWorkspaces(registry, resolver);

    const a = workspaces.find((w) => w.workspaceId === "wks_a")!;
    const b = workspaces.find((w) => w.workspaceId === "wks_b")!;
    expect(a.configured).toBe(true);
    expect(a.paused).toBe(true);
    expect(b.configured).toBe(false);
    expect(b.paused).toBe(false);
  });

  it("keeps removed Workspaces selectable as missing read-only entries", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-api-")));
    const { registry } = registryWith(store, { wks_removed: resolved("wks_removed"), wks_live: resolved("wks_live") });
    await registry.select("wks_removed");
    const resolver = { list: vi.fn().mockResolvedValue([summaryFor("wks_live")]) };

    const { workspaces } = await listWorkspaces(registry, resolver);

    expect(workspaces.map((workspace) => workspace.workspaceId)).toEqual(["wks_live", "wks_removed"]);
    expect(workspaces.find((workspace) => workspace.workspaceId === "wks_removed")).toMatchObject({
      status: "missing", available: false, configured: true, directory: "/repo", branch: "main",
    });
    expect(workspaces.find((workspace) => workspace.workspaceId === "wks_removed")?.unavailableReason).toMatch(/not found/i);
  });

  it("degrades to persisted configs when the resolver list fails", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-api-")));
    const { registry } = registryWith(store, { wks_a: resolved("wks_a") });
    await registry.select("wks_a");
    const keyA = workspaceStateKey("wks_a");
    const cfgA = await store.read<WorkspaceConfig>("workspace-configs", keyA);
    await store.write("workspace-configs", keyA, { ...cfgA!, paused: true });

    const resolver = { list: vi.fn().mockRejectedValue(new Error("paseo offline")) };
    const { workspaces } = await listWorkspaces(registry, resolver);

    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({
      workspaceId: "wks_a",
      status: "inaccessible",
      available: false,
      configured: true,
      paused: true,
      directory: "/repo",
      branch: "main",
    });
    expect(workspaces[0].unavailableReason).toMatch(/unavailable/i);
  });

  it("rejects selecting an unknown workspace", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-api-")));
    const { registry } = registryWith(store, {});
    await expect(selectWorkspace(registry, { workspaceId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps revision stable when only lastSeenAt changes", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-api-")));
    let now = FIXED;
    const { registry } = registryWith(store, { wks_a: resolved("wks_a") }, () => now);
    const first = await selectWorkspace(registry, { workspaceId: "wks_a" });
    now = "2026-12-01T01:00:00.000Z";
    const second = await selectWorkspace(registry, { workspaceId: "wks_a" });
    expect(first.revision).toBe(second.revision);
    expect(first.config.lastSeenAt).not.toBe(second.config.lastSeenAt);
  });
});
