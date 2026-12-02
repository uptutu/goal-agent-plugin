import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { Scheduler } from "./scheduler";
import type { PaseoApi } from "./paseo-types";

type Hook = (input: unknown, context: { paseo: PaseoApi }) => Promise<void>;
type SettingsListener = (state: { status: string; values: Record<string, unknown> }) => void;

const paseoWorkspace = {
  id: "wks_fresh",
  title: "Alpha",
  name: "alpha",
  projectId: "proj_1",
  projectDisplayName: "Alpha project",
  workspaceDirectory: "/repo",
  projectRootPath: "/repo",
  projectKind: "git",
  gitRuntime: { currentBranch: "main" },
  background: false,
};

const paseoProject = {
  projectId: "proj_1",
  projectKey: "alpha",
  projectDisplayName: "Alpha project",
  projectCustomName: null,
  projectCustomIconRevision: null,
  projectIconRevision: null,
  projectRootPath: "/repo",
  projectKind: "git" as const,
};

const paseo = {
  workspaces: {
    list: async () => ({ entries: [paseoWorkspace], pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id }) }),
  },
  projects: {
    list: async () => ({ projects: [paseoProject] }),
  },
} as unknown as PaseoApi;

/**
 * A fresh install: the state directory is missing, so the plugin has no store and every
 * Project-scoped read that resolves services fails (`projects.list`, `project.select`, the RSI
 * API, and the turn hook through `gated`). The operator sets the state directory natively
 * afterwards.
 */
function harness(values: Record<string, unknown>, options: { deliverEvents?: boolean } = {}) {
  const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
  const hooks: Hook[] = [];
  const listeners: SettingsListener[] = [];
  let current = values;
  const settings = options.deliverEvents === false
    // A host that does not deliver settings events: the plugin only learns about the new value by
    // reading it again.
    ? { read: async () => ({ status: "ready", values: current }) }
    : {
      read: async () => ({ status: "ready", values: current }),
      subscribe: (listener: SettingsListener) => { listeners.push(listener); return () => {}; },
    };
  const server = {
    registerSettings: () => settings,
    handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
      handled.set(rpc.name, handler);
    },
    addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
  } as unknown as PluginServerContext;
  let cleanup: (() => Promise<void>) | undefined;
  return {
    handled,
    hooks,
    server,
    /** Wraps contribute so afterEach can tear down the scheduler and subscription. */
    contribute(srv: PluginServerContext) {
      cleanup = contribute(srv) as (() => Promise<void>) | undefined;

    },
    teardown: async () => {
      await cleanup?.();
    },
    /** The operator changes the native settings document. */
    setNative(next: Record<string, unknown>) {
      current = next;
      for (const listener of listeners) listener({ status: "ready", values: next });
    },
    /** The native document changes without the daemon delivering an event. */
    changeNative(next: Record<string, unknown>) {
      current = next;
    },
  };
}

type ListHandler = (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ projects: unknown[] }>;

describe("first run without a state directory", () => {
  it("fails every Project read while the state directory is missing", async () => {
    const { handled, hooks, server, teardown, contribute: run } = harness({ stateDir: "", defaultBranch: "main" });
    run(server);
    await hooks[0]({}, { paseo });

    const list = handled.get("goal-agent.projects.list") as ListHandler;
    await expect(list({}, { paseo })).rejects.toMatchObject({ code: "STATE_DIR_REQUIRED" });
    await teardown();
  });

  it("serves Projects on the next call once the state directory appears", async () => {
    const root = await mkdtemp(join(tmpdir(), "first-run-"));
    const { handled, hooks, server, setNative, teardown, contribute: run } = harness({ stateDir: "", defaultBranch: "main" });
    run(server);
    await hooks[0]({}, { paseo });

    const list = handled.get("goal-agent.projects.list") as ListHandler;
    await expect(list({}, { paseo })).rejects.toMatchObject({ code: "STATE_DIR_REQUIRED" });

    // The operator sets the state directory in Paseo's native settings.
    setNative({ stateDir: root, defaultBranch: "main" });

    // No reload: the plugin boots with the new value on the next call.
    const { projects } = await list({}, { paseo });
    expect(projects.length).toBeGreaterThan(0);

    // The turn hook waits for all three gates (workspace, runtime, scheduler), so it only resolves
    // when the whole runtime — not just the store — came up.
    await expect(hooks[0]({}, { paseo })).resolves.toBeUndefined();
    await teardown();
  });

  it("recovers on the next call when the daemon delivers no settings event", async () => {
    const root = await mkdtemp(join(tmpdir(), "first-run-silent-"));
    const { handled, hooks, server, changeNative, teardown, contribute: run } = harness({ stateDir: "", defaultBranch: "main" }, { deliverEvents: false });
    run(server);
    await hooks[0]({}, { paseo });

    const list = handled.get("goal-agent.projects.list") as ListHandler;
    await expect(list({}, { paseo })).rejects.toMatchObject({ code: "STATE_DIR_REQUIRED" });

    // The native document changes, but nothing tells the plugin about it. The next call has to
    // boot again instead of reusing the boot that found no state directory.
    changeNative({ stateDir: root, defaultBranch: "main" });

    const { projects } = await list({}, { paseo });
    expect(projects.length).toBeGreaterThan(0);
    await teardown();
  });

  it("boots the runtime once, not on every call, after the recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "first-run-once-"));
    const start = vi.spyOn(Scheduler.prototype, "start").mockImplementation(async () => {
      console.log("[DBG-SPY] start invoked\n" + new Error().stack?.split("\n").slice(1, 5).join("\n"));
    });
    let teardown: (() => Promise<void>) | undefined;
    try {
      const { handled, hooks, server, setNative, teardown: cleanup, contribute: run } = harness({ stateDir: "", defaultBranch: "main" });
      teardown = cleanup;
      run(server);
      await hooks[0]({}, { paseo });

      const list = handled.get("goal-agent.projects.list") as ListHandler;
      await expect(list({}, { paseo })).rejects.toMatchObject({ code: "STATE_DIR_REQUIRED" });

      setNative({ stateDir: root, defaultBranch: "main" });
      await hooks[0]({}, { paseo });
      await hooks[0]({}, { paseo });

      // A gate that keeps dropping its result would rebuild the runtime — and restart the
      // scheduler — on every call. The scheduler must start exactly once.
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      await teardown?.();
      start.mockRestore();
    }
  });

  it("keeps the running store when the native state directory moves to another path", async () => {
    const first = await mkdtemp(join(tmpdir(), "first-run-a-"));
    const second = await mkdtemp(join(tmpdir(), "first-run-b-"));
    const { handled, hooks, server, setNative, teardown, contribute: run } = harness({ stateDir: first, defaultBranch: "main" });
    run(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }, context: { paseo: PaseoApi }) => Promise<unknown>;
    const list = handled.get("goal-agent.projects.list") as ListHandler;
    await select({ workspaceId: "project:v1:proj_1" }, { paseo });

    // The native document points at another directory. The store does not move on its own: the
    // binding above still lives in the first directory, so a move needs an explicit reload.
    setNative({ stateDir: second, defaultBranch: "main" });
    await list({}, { paseo });
    await select({ workspaceId: "project:v1:proj_1" }, { paseo });

    expect(existsSync(join(first, "project-configs"))).toBe(true);
    expect(existsSync(join(second, "project-configs"))).toBe(false);
    await teardown();
  });
});
