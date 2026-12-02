import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PaseoApi } from "./paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { StateStore } from "./state/store";
import { HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID, normalizeOverlay } from "./host-settings";
import { projectScope } from "../shared/project";

const SCOPE_FRESH = projectScope("proj_fresh");

type Hook = (input: unknown, context: { paseo: PaseoApi }) => Promise<void>;
type SettingsListener = (state: { status: "ready"; values: Record<string, unknown> }) => void | Promise<void>;

const paseoWorkspace = {
  id: "wks_fresh", title: "Alpha", name: "alpha", projectId: "proj_fresh", projectDisplayName: "Alpha project",
  workspaceDirectory: "/repo", projectRootPath: "/repo", projectKind: "git",
  gitRuntime: { currentBranch: "main" }, background: false,
};

const paseoProject = {
  projectId: "proj_fresh", projectKey: "alpha", projectDisplayName: "Alpha project",
  projectCustomName: null, projectCustomIconRevision: null, projectIconRevision: null,
  projectRootPath: "/repo", projectKind: "git" as const,
};

const paseo = {
  workspaces: {
    list: async () => ({ entries: [paseoWorkspace], pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id }) }),
  },
  projects: { list: async () => ({ projects: [paseoProject] }) },
} as unknown as PaseoApi;

/**
 * Harness modelling the real settings contract: a *mutable* native document plus `subscribe`, so a
 * test can change the native values the way the host settings surface would and deliver the event.
 */
function harness(initial: Record<string, unknown>) {
  const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
  const counts = new Map<string, number>();
  const hooks: Hook[] = [];
  const listeners: SettingsListener[] = [];
  let native = { ...initial };
  let unsubscribed = 0;

  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: native }),
      subscribe: (listener: SettingsListener) => {
        listeners.push(listener);
        return () => { unsubscribed += 1; };
      },
    }),
    handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
      counts.set(rpc.name, (counts.get(rpc.name) ?? 0) + 1);
      handled.set(rpc.name, handler);
    },
    addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
  } as unknown as PluginServerContext;

  /** Mutates the native settings document and delivers the event, as the host surface would. */
  const changeNative = async (patch: Record<string, unknown>) => {
    native = { ...native, ...patch };
    for (const listener of listeners) await listener({ status: "ready", values: native });
  };

  return {
    handled, counts, hooks, server, changeNative,
    get listenerCount() { return listeners.length; },
    get unsubscribed() { return unsubscribed; },
    get native() { return native; },
  };
}

type Read = (input: Record<string, never>) => Promise<{ revision: string; values: Record<string, unknown> }>;
type Save = (input: { revision: string; values: Record<string, unknown> }) => Promise<{ revision: string; values: Record<string, unknown> }>;

async function booted(initial: Record<string, unknown>) {
  const h = harness(initial);
  contribute(h.server);
  await h.hooks[0]({}, { paseo });
  return {
    ...h,
    read: h.handled.get("goal-agent.settings.read") as Read,
    save: h.handled.get("goal-agent.settings.save") as Save,
  };
}

const hostValues = (root: string) => ({ stateDir: root, defaultBranch: "main", globalMemoryDir: "/global", globalMemoryMode: "read-only" });

describe("Host settings overlay reconciliation", () => {
  it("round-trips a plugin save", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    const saved = await h.save({
      revision: (await h.read({})).revision,
      values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: { provider: "other/model" } },
    });
    expect(saved.values.defaultBranch).toBe("develop");
    expect(saved.values.workspaceDefaults).toMatchObject({ provider: "other/model" });

    const reread = await h.read({});
    expect(reread.values.defaultBranch).toBe("develop");
    expect(reread.values.workspaceDefaults).toMatchObject({ provider: "other/model" });
    expect(reread.revision).toBe(saved.revision);
  });

  it("stops shadowing a native field once the native document changes it", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    await h.save({ revision: (await h.read({})).revision, values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } });
    expect((await h.read({})).values.defaultBranch).toBe("develop");

    // The host edits the same field natively: the newer native intent must win from now on.
    await h.changeNative({ defaultBranch: "release" });
    expect((await h.read({})).values.defaultBranch).toBe("release");

    const overlay = normalizeOverlay(await new StateStore(root).read(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID));
    expect(overlay.values).not.toHaveProperty("defaultBranch");
  });

  it("reconciles eagerly from the subscription, without waiting for a Host settings read", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));
    await h.save({ revision: (await h.read({})).revision, values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } });

    await h.changeNative({ defaultBranch: "release" });

    // Inspect the persisted overlay directly: no Host settings read has happened since the native
    // change, so only the subscription can have evicted the now-stale key.
    const overlay = normalizeOverlay(await new StateStore(root).read(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID));
    expect(overlay.values).not.toHaveProperty("defaultBranch");
    expect(overlay.nativeSeen).toMatchObject({ defaultBranch: "release" });
  });

  it("reconciles a native change made while the plugin was not subscribed", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));
    await h.save({ revision: (await h.read({})).revision, values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } });

    // A fresh contribute() over the same state dir with a different native value stands in for a
    // native edit made while the plugin was stopped: the read-path reconciliation must catch it.
    const next = await booted({ ...hostValues(root), defaultBranch: "release" });
    expect((await next.read({})).values.defaultBranch).toBe("release");
  });

  it("keeps plugin-owned values when an unrelated native field changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    await h.save({
      revision: (await h.read({})).revision,
      values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: { provider: "other/model", automationMode: "observe" } },
    });

    await h.changeNative({ globalMemoryDir: "/moved" });
    const values = (await h.read({})).values;
    expect(values.defaultBranch, "an unrelated native change must not discard plugin-owned keys").toBe("develop");
    expect(values.workspaceDefaults).toMatchObject({ provider: "other/model", automationMode: "observe" });
    expect(values.globalMemoryDir).toBe("/moved");
  });

  it("merges a partial save into the overlay instead of replacing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    await h.save({
      revision: (await h.read({})).revision,
      values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: { provider: "other/model" }, globalMemoryMode: "off" },
    });
    // A later save that omits globalMemoryMode must not drop the previously saved value.
    await h.save({ revision: (await h.read({})).revision, values: { stateDir: root, defaultBranch: "release", workspaceDefaults: { provider: "other/model" } } });

    const values = (await h.read({})).values;
    expect(values.defaultBranch).toBe("release");
    expect(values.globalMemoryMode).toBe("off");
  });

  it("keeps native stateDir authoritative and never overlay-authored", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    await h.save({ revision: (await h.read({})).revision, values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } });
    const overlay = normalizeOverlay(await new StateStore(root).read(HOST_SETTINGS_COLLECTION, HOST_SETTINGS_ID));
    expect(overlay.values, "stateDir must never be overlay-authored").not.toHaveProperty("stateDir");
    expect((await h.read({})).values.stateDir).toBe(root);
  });

  it("subscribes once and does not duplicate handlers across a re-boot", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    // A settings save re-runs boot(); a native change then re-enters reconciliation.
    await h.save({ revision: (await h.read({})).revision, values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } });
    await h.changeNative({ globalMemoryDir: "/moved" });

    expect(h.listenerCount, "the native settings subscription must be attached exactly once").toBe(1);
    for (const name of ["goal-agent.settings.read", "goal-agent.settings.save", "goal-agent.projects.list", "goal-agent.project.select", "goal-agent.project-settings.read", "goal-agent.project-settings.save", "goal-agent.rsi.scan-now", "goal-agent.rsi.opportunity.decision"]) {
      expect(h.counts.get(name), `${name} registered ${h.counts.get(name)} times`).toBe(1);
    }
  });

  it("applies the reconciled defaults to a newly bound Workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-rec-"));
    const h = await booted(hostValues(root));

    await h.save({
      revision: (await h.read({})).revision,
      values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { provider: "other/model", automationMode: "observe" } },
    });

    const select = h.handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ config: { provider: string; automationMode: string } }>;
    expect((await select({ workspaceId: SCOPE_FRESH })).config).toMatchObject({ provider: "other/model", automationMode: "observe" });
  });
});
