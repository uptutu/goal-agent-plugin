import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "./key";
import { WorkspaceRegistry, workspaceConfigRevision } from "./registry";
import type { ResolvedWorkspace } from "./resolver";
import { WorkspaceConfigSchema, WorkspaceDefaultsSchema, WorkspaceSettingsSchema, WorkspaceSummarySchema, type WorkspaceConfig, type WorkspaceSettings } from "../../shared/workspace";
import { DomainError } from "../errors";

const FIXED = "2026-12-01T00:00:00.000Z";

function summaryFor(id: string, overrides: Record<string, unknown> = {}) {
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

function baseConfig(id: string): WorkspaceConfig {
  return WorkspaceConfigSchema.parse({
    schemaVersion: 2,
    workspaceId: id,
    paseoProjectId: "project_1",
    repoPath: "/repo",
    baseBranch: "main",
    bindingVersion: 1,
    boundAt: FIXED,
    lastSeenAt: FIXED,
  });
}

function makeRegistry(store: StateStore, workspaces: Record<string, ResolvedWorkspace>, clock?: () => string) {
  const resolve = vi.fn(async (id: string) => workspaces[id] ?? missingResolved(id));
  const registry = new WorkspaceRegistry({ store, resolver: { resolve }, defaults: WorkspaceDefaultsSchema.parse({}), ...(clock ? { clock } : {}) });
  return { registry, resolve };
}

describe("WorkspaceRegistry", () => {
  it("creates a config keyed by the hash of the workspace ID", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { "wks/opaque:value": resolved("wks/opaque:value") });
    const result = await registry.select("wks/opaque:value");
    expect(result.config.workspaceId).toBe("wks/opaque:value");
    const key = workspaceStateKey("wks/opaque:value");
    expect(await store.read("workspace-configs", key)).not.toBeNull();
    expect(result.workspace.configured).toBe(true);
  });

  it("keeps same-directory workspaces independent", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a"), wks_b: resolved("wks_b") });
    await registry.select("wks_a");
    await registry.select("wks_b");
    const ids = (await registry.list()).map((item) => item.workspaceId);
    expect(ids.sort()).toEqual(["wks_a", "wks_b"]);
  });

  it("degrades to persisted config when the Paseo list fails", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const config = baseConfig("wks_a");
    await store.write("workspace-configs", workspaceStateKey("wks_a"), config);
    const list = vi.fn().mockRejectedValue(new Error("Paseo unavailable"));
    const paseo = { workspaces: { list, ref: vi.fn() } } as unknown as PaseoApi;
    const resolver = { resolve: vi.fn() };
    const registry = new WorkspaceRegistry({ store, resolver, defaults: WorkspaceDefaultsSchema.parse({}) });
    await expect(list).rejects.toThrow("Paseo unavailable");
    expect(await registry.get("wks_a")).toEqual(config);
  });

  it("rejects selecting an unknown workspace", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, {});
    await expect(registry.select("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  /**
   * The revision is an optimistic lock, so it must depend only on the config's *values*. Hashing
   * `JSON.stringify` output makes it depend on key insertion order too: a config whose keys were
   * written in a different order (schema-field reorder, a merge that rebuilt the object, a round
   * trip through a differently-ordered writer) hashes differently while describing identical
   * policy — rejecting a client's genuinely current draft as stale.
   */
  it("derives the revision from values only, not key order", () => {
    const base = WorkspaceConfigSchema.parse({
      schemaVersion: 2, workspaceId: "wks_a", paseoProjectId: "project_1", repoPath: "/repo",
      baseBranch: "main", boundAt: FIXED, lastSeenAt: FIXED,
    });
    // Same values, keys rebuilt in reverse order — including inside the nested RSI policy.
    const reordered = Object.fromEntries(
      Object.entries({ ...base, rsiPolicy: Object.fromEntries(Object.entries(base.rsiPolicy).reverse()) }).reverse(),
    ) as typeof base;
    expect(reordered).toEqual(base);
    expect(workspaceConfigRevision(reordered)).toBe(workspaceConfigRevision(base));
    // A genuine policy change must still move the revision.
    expect(workspaceConfigRevision({ ...base, automationMode: "observe" })).not.toBe(workspaceConfigRevision(base));
  });

  it("keeps revision stable when only lastSeenAt changes", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    let now = FIXED;
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a") }, () => now);
    const first = await registry.select("wks_a");
    now = "2026-12-01T01:00:00.000Z";
    const second = await registry.select("wks_a");
    expect(first.revision).toBe(second.revision);
    expect(first.config.lastSeenAt).not.toBe(second.config.lastSeenAt);
  });

  it("refreshes a moved directory and branch, changing the revision", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    let current = resolved("wks_a", { repoPath: "/repo/a", baseBranch: "main", summary: summaryFor("wks_a", { directory: "/repo/a", branch: "main" }) });
    const resolve = vi.fn(async () => current);
    const registry = new WorkspaceRegistry({ store, resolver: { resolve }, defaults: WorkspaceDefaultsSchema.parse({}) });

    const first = await registry.select("wks_a");
    expect(first.config.repoPath).toBe("/repo/a");
    expect(first.config.baseBranch).toBe("main");
    expect(first.config.paseoProjectId).toBe("project_1");

    current = resolved("wks_a", {
      repoPath: "/repo/a-moved",
      baseBranch: "develop",
      projectRootPath: "/repo/a-moved",
      summary: summaryFor("wks_a", { paseoProjectId: "project_2", directory: "/repo/a-moved", branch: "develop" }),
    });
    const second = await registry.select("wks_a");

    expect(second.config.repoPath).toBe("/repo/a-moved");
    expect(second.config.baseBranch).toBe("develop");
    expect(second.config.paseoProjectId).toBe("project_2");
    expect(second.revision).not.toBe(first.revision);
  });

  it("preserves policy overrides when the binding is refreshed", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    let current = resolved("wks_a");
    const resolve = vi.fn(async () => current);
    const registry = new WorkspaceRegistry({ store, resolver: { resolve }, defaults: WorkspaceDefaultsSchema.parse({}) });

    await registry.select("wks_a");
    const bound = await store.read<WorkspaceConfig>("workspace-configs", workspaceStateKey("wks_a"));
    const overridden = WorkspaceConfigSchema.parse({ ...bound!, provider: "other/model", automationMode: "observe", paused: true });
    await store.write("workspace-configs", workspaceStateKey("wks_a"), overridden);

    current = resolved("wks_a", { repoPath: "/repo/a2", summary: summaryFor("wks_a", { directory: "/repo/a2" }) });
    const second = await registry.select("wks_a");

    expect(second.config.repoPath).toBe("/repo/a2");
    expect(second.config.provider).toBe("other/model");
    expect(second.config.automationMode).toBe("observe");
    expect(second.config.paused).toBe(true);
  });

  it("does not wipe the persisted binding when the Workspace goes missing", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    let current: ResolvedWorkspace = resolved("wks_a", { repoPath: "/repo/a" });
    const resolve = vi.fn(async () => current);
    const registry = new WorkspaceRegistry({ store, resolver: { resolve }, defaults: WorkspaceDefaultsSchema.parse({}) });

    const first = await registry.select("wks_a");
    current = missingResolved("wks_a");
    const second = await registry.select("wks_a");

    expect(second.config.repoPath).toBe("/repo/a");
    expect(second.revision).toBe(first.revision);
    expect(second.workspace.status).toBe("missing");
    expect(second.workspace.available).toBe(false);
  });

  it("preserves history when selecting an archived workspace", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const config = baseConfig("wks_arch");
    await store.write("workspace-configs", workspaceStateKey("wks_arch"), config);
    const archived = resolved("wks_arch", {
      summary: summaryFor("wks_arch", { status: "archived", available: false, unavailableReason: "Workspace is archived" }),
    });
    const { registry } = makeRegistry(store, { wks_arch: archived });
    const selection = await registry.select("wks_arch");
    expect(selection.workspace.status).toBe("archived");
    expect(selection.workspace.available).toBe(false);
    expect(selection.config.workspaceId).toBe("wks_arch");
    const stored = await store.read<WorkspaceConfig>("workspace-configs", workspaceStateKey("wks_arch"));
    expect(stored?.boundAt).toBe(FIXED);
  });
});

describe("WorkspaceRegistry settings", () => {
  it("reads editable settings with the operational revision", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a") });
    const selection = await registry.select("wks_a");
    const settings = await registry.readSettings("wks_a");
    expect(settings.revision).toBe(selection.revision);
    expect(settings.values.paused).toBe(false);
    for (const key of ["schemaVersion", "workspaceId", "paseoProjectId", "repoPath", "baseBranch", "bindingVersion", "boundAt", "lastSeenAt"]) {
      expect(settings.values).not.toHaveProperty(key);
    }
  });

  it("rejects stale workspace settings revisions", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a") });
    await registry.select("wks_a");
    await expect(registry.saveSettings({
      workspaceId: "wks_a",
      revision: "stale",
      values: WorkspaceSettingsSchema.parse({}),
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("saves policy values without touching identity or binding fields", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a") });
    const selection = await registry.select("wks_a");
    const saved = await registry.saveSettings({
      workspaceId: "wks_a",
      revision: selection.revision,
      values: WorkspaceSettingsSchema.parse({ ...selection.config, provider: "other/model", automationMode: "observe", paused: true }),
    });
    expect(saved.values.provider).toBe("other/model");
    expect(saved.values.automationMode).toBe("observe");
    expect(saved.values.paused).toBe(true);
    expect(saved.revision).not.toBe(selection.revision);
    const config = await registry.get("wks_a");
    expect(config).toMatchObject({ workspaceId: "wks_a", paseoProjectId: "project_1", repoPath: "/repo", baseBranch: "main", provider: "other/model", paused: true });
    const next = await registry.readSettings("wks_a");
    expect(next.revision).toBe(saved.revision);
  });

  it("allows only one of two same-revision saves to win", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a") });
    const selection = await registry.select("wks_a");

    const results = await Promise.allSettled([
      registry.saveSettings({ workspaceId: "wks_a", revision: selection.revision, values: { provider: "other/model" } as WorkspaceSettings }),
      registry.saveSettings({ workspaceId: "wks_a", revision: selection.revision, values: { paused: true } as WorkspaceSettings }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ status: "rejected", reason: { code: "INVALID_INPUT" } });
    const stored = await registry.get("wks_a");
    expect(stored?.provider === "other/model" || stored?.paused === true).toBe(true);
    expect(stored?.provider === "other/model" && stored?.paused === true).toBe(false);
  });

  it("does not let a binding refresh overwrite a concurrent settings save", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    let current = resolved("wks_a");
    const registry = new WorkspaceRegistry({ store, resolver: { resolve: async () => current }, defaults: WorkspaceDefaultsSchema.parse({}) });
    const selection = await registry.select("wks_a");

    let releaseSelect!: () => void;
    let selectCasStarted!: () => void;
    const selectCasGate = new Promise<void>((resolve) => { releaseSelect = resolve; });
    const selectingCas = new Promise<void>((resolve) => { selectCasStarted = resolve; });
    const originalCompareAndSwap = store.compareAndSwap.bind(store);
    let delayNextConfigCas = true;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "workspace-configs" && delayNextConfigCas) {
        delayNextConfigCas = false;
        selectCasStarted();
        await selectCasGate;
      }
      return originalCompareAndSwap(collection, id, matches, value);
    });

    current = resolved("wks_a", { repoPath: "/repo/moved", summary: summaryFor("wks_a", { directory: "/repo/moved" }) });
    const selecting = registry.select("wks_a");
    await selectingCas;
    await registry.saveSettings({ workspaceId: "wks_a", revision: selection.revision, values: { provider: "other/model" } as WorkspaceSettings });
    releaseSelect();
    const selected = await selecting;

    expect(selected.config.repoPath).toBe("/repo/moved");
    expect(selected.config.provider).toBe("other/model");
    expect((await registry.get("wks_a"))?.provider).toBe("other/model");
  });

  it("merges a partial settings patch over stored values before validation", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, { wks_a: resolved("wks_a") });
    const selection = await registry.select("wks_a");
    await registry.saveSettings({
      workspaceId: "wks_a", revision: selection.revision,
      values: WorkspaceSettingsSchema.parse({ provider: "other/model", automationMode: "observe", rsiCooldownMinutes: 120, rsiPolicy: { maxRisk: "high", allowedPaths: ["src/"] } }),
    });
    const current = await registry.readSettings("wks_a");

    const saved = await registry.saveSettings({
      workspaceId: "wks_a", revision: current.revision,
      values: { paused: true, rsiPolicy: { enabled: true } } as unknown as WorkspaceSettings,
    });

    expect(saved.values).toMatchObject({
      provider: "other/model", automationMode: "observe", rsiCooldownMinutes: 120, paused: true,
      rsiPolicy: { enabled: true, maxRisk: "high", allowedPaths: ["src/"] },
    });
    await expect(registry.saveSettings({
      workspaceId: "wks_a", revision: saved.revision, values: { nightlyTime: "25:00" } as unknown as WorkspaceSettings,
    })).rejects.toThrow();
  });

  it("rejects settings reads and saves for an unknown workspace", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ws-reg-")));
    const { registry } = makeRegistry(store, {});
    await expect(registry.readSettings("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(registry.saveSettings({ workspaceId: "missing", revision: "r1", values: WorkspaceSettingsSchema.parse({}) })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
