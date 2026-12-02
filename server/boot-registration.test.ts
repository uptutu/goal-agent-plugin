import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { GoalRecordSchema, type GoalRecord } from "../shared/model";
import { StateStore } from "./state/store";

type Hook = (input: unknown, context: { paseo: PaseoApi }) => Promise<void>;

/**
 * Harness for `contribute()`: a fresh v4 install has only `stateDir` (no legacy `repoPath`),
 * so the Workspace RPCs must be registered before the legacy repoPath boot gate returns.
 */
function harness(values: Record<string, unknown>) {
  const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
  const hooks: Hook[] = [];
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values }) }),
    handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
      handled.set(rpc.name, handler);
    },
    addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
  } as unknown as PluginServerContext;
  return { handled, hooks, server };
}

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

const paseo = {
  workspaces: {
    list: async () => ({ entries: [paseoWorkspace], pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id }) }),
  },
} as unknown as PaseoApi;

describe("workspace API registration at boot", () => {
  it("registers list/select before the legacy repoPath gate", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    expect(hooks).toHaveLength(1);
    await hooks[0]({}, { paseo });
    expect([...handled.keys()]).toContain("goal-agent.workspaces.list");
    expect([...handled.keys()]).toContain("goal-agent.workspace.select");
  });

  it("selects and lists a Workspace on a fresh install with only stateDir", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<{ workspace: { workspaceId: string; configured: boolean }; config: { repoPath: string; schemaVersion: number } }>;
    const selection = await select({ workspaceId: "wks_fresh" });
    expect(selection.workspace.workspaceId).toBe("wks_fresh");
    expect(selection.workspace.configured).toBe(true);
    expect(selection.config.repoPath).toBe("/repo");
    expect(selection.config.schemaVersion).toBe(2);

    const list = handled.get("goal-agent.workspaces.list") as (input: Record<string, never>) => Promise<{ workspaces: Array<{ workspaceId: string; configured: boolean }> }>;
    const { workspaces } = await list({});
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({ workspaceId: "wks_fresh", configured: true });
  });
});

describe("register-once guards", () => {
  it("registers Workspace and RSI handlers exactly once across a settings-save re-boot", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const counts = new Map<string, number>();
    const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
    const hooks: Hook[] = [];
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, projectId: "project_1", repoPath: "", defaultBranch: "main" } }) }),
      handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
        counts.set(rpc.name, (counts.get(rpc.name) ?? 0) + 1);
        handled.set(rpc.name, handler);
      },
      addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
    } as unknown as PluginServerContext;
    contribute(server);
    await hooks[0]({}, { paseo });

    // A settings save triggers a re-boot (bootGate.reset + attach); registration must not duplicate.
    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>) => Promise<{ revision: string; values: Record<string, unknown> }>;
    const current = await read({});
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await save({
      revision: current.revision,
      values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } },
    });

    for (const name of ["goal-agent.workspaces.list", "goal-agent.workspace.select", "goal-agent.workspace-settings.read", "goal-agent.workspace-settings.save", "goal-agent.migration.status", "goal-agent.migration.map-legacy-project", "goal-agent.rsi.scan-now", "goal-agent.rsi.opportunity.decision", "goal-agent.rsi.memory.purge", "goal-agent.rsi.skill.decision", "goal-agent.rsi.policy-suggestion.decision"]) {
      expect(counts.get(name), `${name} registered ${counts.get(name)} times`).toBe(1);
    }
  });

  it("retries a mid-group registration failure without duplicating earlier RPC names", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const counts = new Map<string, number>();
    const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
    const hooks: Hook[] = [];
    // The first RSI handler succeeds, the second throws. A group-level retry flag would register
    // the first name twice; registration must be tracked per RPC name instead.
    let failSecondRsi = true;
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main" } }) }),
      handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
        if (failSecondRsi && rpc.name === "goal-agent.rsi.opportunity.decision") throw new Error("SDK rejected the RSI registration");
        counts.set(rpc.name, (counts.get(rpc.name) ?? 0) + 1);
        handled.set(rpc.name, handler);
      },
      addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
    } as unknown as PluginServerContext;
    contribute(server);
    await expect(hooks[0]({}, { paseo })).rejects.toThrow(/RSI registration/);
    expect(counts.get("goal-agent.workspaces.list")).toBe(1);
    expect(counts.get("goal-agent.rsi.scan-now")).toBe(1);
    expect(counts.get("goal-agent.rsi.opportunity.decision")).toBeUndefined();

    // A settings save is the real re-boot path (bootGate.reset + attach).
    failSecondRsi = false;
    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>) => Promise<{ revision: string }>;
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await save({ revision: (await read({})).revision, values: { stateDir: root, defaultBranch: "main", workspaceDefaults: {} } });

    for (const name of ["goal-agent.workspaces.list", "goal-agent.rsi.scan-now", "goal-agent.rsi.opportunity.decision", "goal-agent.rsi.memory.purge", "goal-agent.rsi.skill.decision", "goal-agent.rsi.policy-suggestion.decision"]) {
      expect(counts.get(name), `${name} must be registered exactly once`).toBe(1);
    }
  });
});

describe("re-boot teardown", () => {
  /**
   * A settings save re-runs `boot()`, which builds and starts a new Scheduler. Without tearing the
   * previous one down first, both keep ticking against the same state — visible here as a doubled
   * number of per-tick Workspace availability resolves.
   */
  it("stops the previous Scheduler before starting a new one", async () => {
    vi.useFakeTimers();
    try {
      const root = await mkdtemp(join(tmpdir(), "boot-reboot-"));
      const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
      const hooks: Hook[] = [];
      const server = {
        registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } } }) }),
        handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => { handled.set(rpc.name, handler); },
        addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
      } as unknown as PluginServerContext;

      contribute(server);
      await hooks[0]({}, { paseo });
      const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<unknown>;
      await select({ workspaceId: "wks_fresh" });
      expect(vi.getTimerCount(), "the first boot starts exactly one Scheduler interval").toBe(1);

      const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ revision: string }>;
      const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<unknown>;
      await save({ revision: (await read({}, { paseo })).revision, values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } } });

      // A leaked Scheduler leaves its own interval behind, so the re-boot would show two.
      expect(vi.getTimerCount(), "the previous Scheduler must be stopped before the new one starts").toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("awaits an old Scheduler tick before starting the replacement Scheduler tick", async () => {
    vi.useFakeTimers();
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const newGate = new Promise<void>((resolve) => { releaseNew = resolve; });
    try {
      const root = await mkdtemp(join(tmpdir(), "boot-reboot-"));
      const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
      const hooks: Hook[] = [];
      let deferRefresh = false;
      let activeRefreshes = 0;
      let maxActiveRefreshes = 0;
      const refresh = vi.fn(async (id: string) => {
        if (!deferRefresh) return { ...paseoWorkspace, id };
        activeRefreshes++;
        maxActiveRefreshes = Math.max(maxActiveRefreshes, activeRefreshes);
        if (activeRefreshes === 1) await oldGate;
        else await newGate;
        activeRefreshes--;
        return { ...paseoWorkspace, id };
      });
      const listWorkspaces = vi.fn(async () => ({ entries: [paseoWorkspace], pageInfo: { nextCursor: null } }));
      const tickingPaseo = {
        workspaces: {
          list: listWorkspaces,
          ref: (id: string) => ({ refresh: () => refresh(id) }),
        },
      } as unknown as PaseoApi;
      const server = {
        registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } } }) }),
        handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => { handled.set(rpc.name, handler); },
        addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
      } as unknown as PluginServerContext;

      contribute(server);
      await hooks[0]({}, { paseo: tickingPaseo });
      const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<unknown>;
      await select({ workspaceId: "wks_fresh" });
      refresh.mockClear();

      deferRefresh = true;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

      const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ revision: string }>;
      const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<unknown>;
      const saving = save({ revision: (await read({}, { paseo: tickingPaseo })).revision, values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } } }, { paseo: tickingPaseo });
      let saveError: unknown;
      void saving.catch((error: unknown) => { saveError = error; });

      await vi.advanceTimersByTimeAsync(20);
      const { setTimeout: delay } = await import("node:timers/promises");
      await delay(50);
      expect(saveError).toBeUndefined();
      expect(listWorkspaces, "reboot must wait for Scheduler teardown before boot migration").toHaveBeenCalledTimes(1);
      expect(maxActiveRefreshes, "the replacement tick must not start while the old tick is live").toBe(1);
      releaseOld();
      await vi.advanceTimersByTimeAsync(20);
      releaseNew();
      await saving;
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      releaseOld?.();
      releaseNew?.();
      vi.useRealTimers();
    }
  });
});

describe("cold-daemon first call", () => {
  /**
   * `boot()` returns a successful no-op while `paseo` is null, and the gate caches that resolved
   * promise. An RPC that gates without first capturing `context.paseo` therefore wedges Workspace
   * registration until the next settings save.
   */
  it("registers the Workspace API when settings.read is the first call on a cold daemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-cold-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    contribute(server);

    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ values: Record<string, unknown> }>;
    const result = await read({}, { paseo });
    expect(result.values.stateDir).toBe(root);

    // The Workspace API must be live off this single call, with no hook or settings save first.
    expect([...handled.keys()]).toContain("goal-agent.workspaces.list");
    const list = handled.get("goal-agent.workspaces.list") as (input: Record<string, never>) => Promise<{ workspaces: Array<{ workspaceId: string }> }>;
    await expect(list({})).resolves.toMatchObject({ workspaces: [expect.objectContaining({ workspaceId: "wks_fresh" })] });
  });

  it("registers the Workspace API when settings.save is the first call on a fresh install", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-cold-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    contribute(server);

    // Save-first: no read, no hook. The handler must capture `context.paseo` before gating, or the
    // gate caches a successful no-op boot and Workspace/RSI registration never happens.
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<{ revision: string; values: Record<string, unknown> }>;
    const saved = await save({ revision: "stale", values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } }, { paseo })
      .catch((error: unknown) => error as Error);
    // A fresh install has no overlay, so "stale" genuinely is stale and the save is refused — but
    // the refusal must still have booted the plugin rather than wedging it.
    expect(String(saved)).toMatch(/reload before saving/);

    expect([...handled.keys()]).toContain("goal-agent.workspaces.list");
    const list = handled.get("goal-agent.workspaces.list") as (input: Record<string, never>) => Promise<{ workspaces: Array<{ workspaceId: string }> }>;
    await expect(list({})).resolves.toMatchObject({ workspaces: [expect.objectContaining({ workspaceId: "wks_fresh" })] });
  });

  it("accepts a save-first call against an existing overlay without a spurious stale revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-cold-"));
    const native = { stateDir: root, defaultBranch: "main" };

    // First process: save an overlay, then capture the revision a client would hold.
    const first = harness(native);
    contribute(first.server);
    const firstRead = first.handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ revision: string }>;
    const firstSave = first.handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<{ revision: string }>;
    const stored = await firstSave(
      { revision: (await firstRead({}, { paseo })).revision, values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: { provider: "other/model" } } },
      { paseo },
    );

    // Second process over the same state dir: a cold daemon whose very first call is a save holding
    // the revision from the previous session. Reading the overlay before boot populates `store`
    // would compute the revision from native values alone and reject a legitimately current one.
    const second = harness(native);
    contribute(second.server);
    const save = second.handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<{ revision: string; values: Record<string, unknown> }>;
    const result = await save(
      { revision: stored.revision, values: { stateDir: root, defaultBranch: "release", workspaceDefaults: { provider: "other/model" } } },
      { paseo },
    );
    expect(result.values.defaultBranch).toBe("release");
    expect(result.values.workspaceDefaults).toMatchObject({ provider: "other/model" });
  });
});

describe("first-boot RPC window", () => {
  /**
   * Handlers are registered mid-`boot()`, before the services they need exist. A call that lands
   * in that window must wait for boot rather than report the misleading STATE_DIR_REQUIRED.
   */
  it("waits for boot instead of failing an RSI RPC with STATE_DIR_REQUIRED", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const captured = new Map<string, (input: never) => Promise<unknown>>();
    const hooks: Hook[] = [];
    let duringRegistration: Promise<unknown> | null = null;
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } } }) }),
      handle: (rpc: { name: string }, handler: (input: never) => Promise<unknown>) => {
        captured.set(rpc.name, handler);
        // Fire the RPC at the exact moment it is registered: `rsiApiServices` is still null here,
        // because the rest of boot() has not run yet.
        if (rpc.name === "goal-agent.rsi.scan-now") duringRegistration = handler({ workspaceId: "wks_unknown", trigger: "manual" } as never);
      },
      addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
    } as unknown as PluginServerContext;
    contribute(server);
    await hooks[0]({}, { paseo });

    expect(duringRegistration).not.toBeNull();
    // It resolves through the booted services: NOT_FOUND for an unknown Workspace, never the
    // STATE_DIR_REQUIRED that a non-waiting lazy provider would have returned.
    await expect(duringRegistration!).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  // `workspaceApiServices` is assigned immediately before `registerApisOnce()`, so this one is an
  // ordering regression guard: it must keep answering from the first call even if that assignment
  // ever moves after registration.
  it("answers a Workspace RPC issued during registration", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const hooks: Hook[] = [];
    let duringRegistration: Promise<{ workspaces: unknown[] }> | null = null;
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main" } }) }),
      handle: (rpc: { name: string }, handler: (input: never) => Promise<unknown>) => {
        if (rpc.name === "goal-agent.workspaces.list") duringRegistration = handler({} as never) as Promise<{ workspaces: unknown[] }>;
      },
      addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
    } as unknown as PluginServerContext;
    contribute(server);
    await hooks[0]({}, { paseo });

    expect(duringRegistration).not.toBeNull();
    await expect(duringRegistration!).resolves.toMatchObject({ workspaces: [expect.objectContaining({ workspaceId: "wks_fresh" })] });
  });
});

describe("Host settings RPC", () => {
  function hostHarness(root: string) {
    const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
    const hooks: Hook[] = [];
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main" } }) }),
      handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => { handled.set(rpc.name, handler); },
      addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
    } as unknown as PluginServerContext;
    return { handled, hooks, server };
  }

  it("round-trips workspaceDefaults without writing deprecated top-level policy", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-host-"));
    const { handled, hooks, server } = hostHarness(root);
    contribute(server);
    await hooks[0]({}, { paseo });

    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>) => Promise<{ revision: string; values: Record<string, unknown> }>;
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<{ revision: string; values: Record<string, unknown> }>;

    const current = await read({});
    const saved = await save({
      revision: current.revision,
      values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: { provider: "other/model", automationMode: "observe", rsiCooldownMinutes: 120 } },
    });
    expect(saved.values.workspaceDefaults).toMatchObject({ provider: "other/model", automationMode: "observe", rsiCooldownMinutes: 120 });

    // The round-trip survives a re-read, and the Host form never persisted the deprecated
    // top-level single-project policy or a Host-level pause.
    const reread = await read({});
    expect(reread.values.workspaceDefaults).toMatchObject({ provider: "other/model", automationMode: "observe", rsiCooldownMinutes: 120 });
    expect(reread.revision).toBe(saved.revision);
    for (const key of ["projectId", "repoPath", "provider", "automationMode", "rsiPolicy", "paused"]) {
      expect(await new StateStore(root).read<Record<string, unknown>>("host-settings", "host"), `Host form must not write ${key}`).not.toHaveProperty(key);
    }
  });

  it("rejects a stale Host settings revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-host-"));
    const { handled, hooks, server } = hostHarness(root);
    contribute(server);
    await hooks[0]({}, { paseo });

    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await expect(save({ revision: "stale", values: { stateDir: root, defaultBranch: "main", workspaceDefaults: {} } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("applies saved workspaceDefaults to a newly bound Workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-host-"));
    const { handled, hooks, server } = hostHarness(root);
    contribute(server);
    await hooks[0]({}, { paseo });

    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>) => Promise<{ revision: string }>;
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await save({
      revision: (await read({})).revision,
      values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { provider: "other/model", automationMode: "observe" } },
    });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<{ config: { provider: string; automationMode: string } }>;
    const selection = await select({ workspaceId: "wks_fresh" });
    expect(selection.config).toMatchObject({ provider: "other/model", automationMode: "observe" });
  });
});

describe("Workspace migration at boot", () => {
  /**
   * The migration runs inside `boot()`. It must map the one exact directory match, backfill the
   * Goal, and report the result through the status RPC — all without the operator doing anything.
   */
  it("maps a legacy project with one exact directory match and reports it", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-migrate-"));
    const store = new StateStore(root);
    await store.write("projects", "project_1", { id: "project_1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "observe", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 });
    await store.write("goals", "goal_a", { schemaVersion: 1, id: "goal_a", projectId: "project_1", status: "merged", rawInput: "legacy goal", specRevision: 0, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", clarificationAnswers: [], clarificationQuestions: [], clarificationMessages: [], questionnaireAnswers: [], assumptions: [], revision: 0, humanStopped: false, clarificationPhase: "idle", kind: "product" });

    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo });

    expect(await store.read<{ workspaceId?: string; schemaVersion: number }>("goals", "goal_a")).toMatchObject({ workspaceId: "wks_fresh", schemaVersion: 2, projectId: "project_1" });
    const status = handled.get("goal-agent.migration.status") as (input: Record<string, never>) => Promise<{ revision: string; mapped: Record<string, string>; unmapped: string[] }>;
    const result = await status({});
    expect(result.mapped).toMatchObject({ project_1: "wks_fresh" });
    expect(result.unmapped).toEqual([]);
    expect(result.revision).not.toBe("");
  });

  it("leaves an unmatched legacy project unmapped and offers it for manual mapping", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-migrate-"));
    const store = new StateStore(root);
    await store.write("projects", "project_1", { id: "project_1", repoPath: "/elsewhere", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "observe", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 });
    await store.write("goals", "goal_a", { schemaVersion: 1, id: "goal_a", projectId: "project_1", status: "merged", rawInput: "legacy goal", specRevision: 0, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", clarificationAnswers: [], clarificationQuestions: [], clarificationMessages: [], questionnaireAnswers: [], assumptions: [], revision: 0, humanStopped: false, clarificationPhase: "idle", kind: "product" });

    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo });

    const status = handled.get("goal-agent.migration.status") as (input: Record<string, never>) => Promise<{ revision: string; unmapped: string[] }>;
    const before = await status({});
    expect(before.unmapped).toEqual(["project_1"]);
    expect(await store.read<{ workspaceId?: string }>("goals", "goal_a")).not.toHaveProperty("workspaceId");

    const map = handled.get("goal-agent.migration.map-legacy-project") as (input: { legacyProjectId: string; workspaceId: string; revision: string }) => Promise<{ mapped: Record<string, string>; unmapped: string[] }>;
    // Mapping requires a bound Workspace: the registry binding is the proof Paseo resolved it.
    await expect(map({ legacyProjectId: "project_1", workspaceId: "wks_fresh", revision: before.revision })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<unknown>;
    await select({ workspaceId: "wks_fresh" });
    const mapped = await map({ legacyProjectId: "project_1", workspaceId: "wks_fresh", revision: before.revision });

    expect(mapped.mapped).toMatchObject({ project_1: "wks_fresh" });
    expect(mapped.unmapped).toEqual([]);
    expect(await store.read<{ workspaceId?: string }>("goals", "goal_a")).toMatchObject({ workspaceId: "wks_fresh" });
  });

  it("does not wedge boot when Paseo cannot list workspaces for the migration", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-migrate-"));
    const store = new StateStore(root);
    await store.write("projects", "project_1", { id: "project_1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "observe", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 });

    const offline = {
      workspaces: {
        list: async () => { throw new Error("paseo offline"); },
        ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id }) }),
      },
    } as unknown as PaseoApi;
    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo: offline });

    // Boot completed: the Workspace API answers (degraded) and the migration left an audit trail.
    expect([...handled.keys()]).toContain("goal-agent.workspaces.list");
    const events = await store.list<{ action: string; result: string }>("events");
    expect(events.some((event) => event.action === "migration.workspace" && event.result === "failed")).toBe(true);
  });
});

describe("legacy identity is no longer a runtime input", () => {
  /**
   * Phase 4: Host-level `projectId`/`repoPath` are not identity inputs any more. A boot that still
   * reads them would write a `projects` config (the legacy single-project runtime) and keep a
   * `currentProject` fallback alive behind every Workspace lookup.
   */
  it("writes no legacy projects config even when projectId and repoPath are still set", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-legacy-"));
    const { hooks, server } = harness({ stateDir: root, projectId: "project_1", repoPath: "/repo", defaultBranch: "main", paused: true });
    contribute(server);
    await hooks[0]({}, { paseo });

    const store = new StateStore(root);
    expect(await store.list("projects"), "the legacy projects collection must never be written").toEqual([]);
    expect(await store.read("projects", "project_1")).toBeNull();
  });

  /**
   * The legacy `projects` collection stays *readable*: the Workspace migration matches a legacy
   * owner's `repoPath` from it, so an existing record must survive boot untouched.
   */
  it("keeps an existing legacy projects record readable for the migration", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-legacy-"));
    const store = new StateStore(root);
    const legacy = { id: "project_1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "observe" as const, nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash" as const, rsiCooldownMinutes: 60 };
    await store.write("projects", "project_1", legacy);

    const { handled, hooks, server } = harness({ stateDir: root, projectId: "project_1", repoPath: "/repo", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo });

    // Untouched: not rewritten with a Host-level `paused`, not deleted.
    expect(await store.read("projects", "project_1")).toEqual(legacy);
    // And still usable as the migration's `repoPath` source — proven by the mapping it produced.
    const status = handled.get("goal-agent.migration.status") as (input: Record<string, never>) => Promise<{ mapped: Record<string, string> }>;
    expect((await status({})).mapped).toMatchObject({ project_1: "wks_fresh" });
  });

  /**
   * RSI policy is Workspace-owned, so the snapshot must echo the *selected Workspace's* policy. The
   * deprecated Host-level `rsiPolicy` is no longer read: echoing it would show one Workspace the
   * automation policy of a different scope, which is exactly what the Phase 4 split removes.
   */
  it("echoes the selected Workspace's RSI policy, not the deprecated Host-level one", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-legacy-"));
    const { handled, hooks, server } = harness({
      stateDir: root, defaultBranch: "main",
      // A deprecated Host-level policy that must never reach the snapshot.
      rsiPolicy: { enabled: true, maxRisk: "high" },
    });
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: "wks_fresh" });
    const wsSave = handled.get("goal-agent.workspace-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await wsSave({ workspaceId: "wks_fresh", revision: selection.revision, values: { rsiPolicy: { enabled: true, maxRisk: "medium", allowedPaths: ["src/"] } } });

    const read = handled.get("goal-agent.snapshot") as (input: { workspaceId: string }, context: { paseo: PaseoApi }) => Promise<{ rsiPolicy: { enabled: boolean; maxRisk: string; allowedPaths: string[] } }>;
    const snapshot = await read({ workspaceId: "wks_fresh" }, { paseo });
    expect(snapshot.rsiPolicy).toMatchObject({ enabled: true, maxRisk: "medium", allowedPaths: ["src/"] });
  });
});

describe("Workspace-scoped runtime gates", () => {
  function countingHarness(values: Record<string, unknown>) {
    const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
    const hooks: Hook[] = [];
    const server = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values }) }),
      handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => {
        handled.set(rpc.name, handler);
      },
      addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
    } as unknown as PluginServerContext;
    return { handled, hooks, server };
  }

  const hostValues = (root: string) => ({
    stateDir: root, repoPath: "", defaultBranch: "main",
    // Observe mode keeps clarification from invoking the mocked Paseo agent runtime.
    workspaceDefaults: { provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "observe", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60, rsiPolicy: {} },
  });

  it("rejects goal.create for a paused workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: "wks_fresh" });
    const wsSave = handled.get("goal-agent.workspace-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await wsSave({ workspaceId: "wks_fresh", revision: selection.revision, values: { paused: true } });

    const create = handled.get("goal-agent.goal.create") as (input: { workspaceId: string; rawInput: string }) => Promise<unknown>;
    await expect(create({ workspaceId: "wks_fresh", rawInput: "Ship it" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("rejects goal.create for an archived (non-active) workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    const archivedPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ ...paseoWorkspace, id: "wks_arch", archivingAt: "2026-01-01T00:00:00.000Z" }], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id, archivingAt: "2026-01-01T00:00:00.000Z" }) }),
      },
    } as unknown as PaseoApi;
    await hooks[0]({}, { paseo: archivedPaseo });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<unknown>;
    await select({ workspaceId: "wks_arch" });
    const create = handled.get("goal-agent.goal.create") as (input: { workspaceId: string; rawInput: string }) => Promise<unknown>;
    await expect(create({ workspaceId: "wks_arch", rawInput: "Ship it" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("rejects approving an RSI opportunity on a paused workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: "wks_fresh" });
    const store = new StateStore(root);
    await store.write("opportunities", "o1", {
      schemaVersion: 1, id: "o1", workspaceId: "wks_fresh", dimension: "logic", type: "logic",
      title: "Fix", summary: "Bug", status: "proposed", evidence: [{ kind: "test", ref: "t", summary: "repro" }],
      acceptance: [], suggestedAcceptance: [], paths: ["src/x.ts"], risk: "low", confidence: 0.8, value: 0.8,
      urgency: 0.5, effort: 0.3, goalAlignment: 0.8, dependencies: [], evidenceAt: "2026-12-01T00:00:00.000Z",
      fingerprint: "fp", createdBy: "goal-agent", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const wsSave = handled.get("goal-agent.workspace-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await wsSave({ workspaceId: "wks_fresh", revision: selection.revision, values: { paused: true } });

    const decide = handled.get("goal-agent.rsi.opportunity.decision") as (input: { workspaceId: string; opportunityId: string; decision: string; reason: string }) => Promise<unknown>;
    await expect(decide({ workspaceId: "wks_fresh", opportunityId: "o1", decision: "approve", reason: "aligned" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // The paused gate runs before the transition: the opportunity is untouched and no Goal exists.
    expect(await store.read<{ status: string }>("opportunities", "o1")).toMatchObject({ status: "proposed" });
    expect(await store.list("goals")).toHaveLength(0);

    // Reject stays available on a paused Workspace for recovery.
    await expect(decide({ workspaceId: "wks_fresh", opportunityId: "o1", decision: "reject", reason: "not aligned" })).resolves.toMatchObject({ status: "rejected" });
  });

  it("does not launch clarification agents from answer, questionnaire, or risk-approval paths on a paused Workspace", async () => {
    const questionnaire = {
      schemaVersion: 1 as const,
      questions: [{
        id: "q1", title: "Which scope?", firstPrinciples: "Scope changes the work", decisionImpact: "Changes paths",
        kind: "single" as const,
        options: [
          { id: "small", label: "Small", benefits: "Fast", costs: "Limited", risks: "Misses cases" },
          { id: "wide", label: "Wide", benefits: "Complete", costs: "Slow", risks: "More review" },
        ],
        recommendedOptionId: "small", recommendationReason: "Start small", reversibility: "easy" as const, required: true,
      }],
    };
    const answers = [{ questionId: "q1", selectedOptionIds: ["small"], customResponse: "", skipped: false }];
    const cases: Array<{ name: string; goal: GoalRecord; invoke: (handled: ReturnType<typeof countingHarness>["handled"]) => Promise<unknown> }> = [
      {
        name: "answer",
        goal: GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_answer", workspaceId: "wks_fresh", status: "clarifying", rawInput: "Clarify", createdAt: "2026-12-01T00:00:00.000Z", clarificationPhase: "answering" }),
        invoke: (handled) => (handled.get("goal-agent.goal.answer") as (input: unknown) => Promise<unknown>)({ workspaceId: "wks_fresh", goalId: "goal_answer", answer: "Keep it small" }),
      },
      {
        name: "questionnaire",
        goal: GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_questionnaire", workspaceId: "wks_fresh", status: "clarifying", rawInput: "Clarify", createdAt: "2026-12-01T00:00:00.000Z", questionnaire, questionnaireAnswers: answers, clarificationPhase: "answering" }),
        invoke: (handled) => (handled.get("goal-agent.goal.questionnaire") as (input: unknown) => Promise<unknown>)({ workspaceId: "wks_fresh", goalId: "goal_questionnaire", answers }),
      },
      {
        name: "risk approval",
        goal: GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_risk", workspaceId: "wks_fresh", status: "blocked", resumeStatus: "clarifying", rawInput: "Clarify", createdAt: "2026-12-01T00:00:00.000Z", questionnaire, questionnaireAnswers: answers, clarificationPhase: "answering" }),
        invoke: (handled) => (handled.get("goal-agent.goal.approve-risk") as (input: unknown) => Promise<unknown>)({ workspaceId: "wks_fresh", goalId: "goal_risk", decision: "approve", reason: "Reviewed" }),
      },
    ];

    for (const testCase of cases) {
      const root = await mkdtemp(join(tmpdir(), "boot-clarify-paused-"));
      const createAgent = vi.fn(async () => ({
        waitForFinish: async () => ({ status: "idle", lastMessage: "{}" }),
        archive: async () => undefined,
        refresh: async () => ({ agent: { status: "idle" } }),
      }));
      const agentPaseo = { ...paseo, agents: { create: createAgent } } as unknown as PaseoApi;
      const { handled, hooks, server } = countingHarness({
        stateDir: root, defaultBranch: "main",
        workspaceDefaults: { provider: "codex/gpt-5.4", automationMode: "propose" },
      });
      contribute(server);
      await hooks[0]({}, { paseo: agentPaseo });
      const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
      const selection = await select({ workspaceId: "wks_fresh" });
      const wsSave = handled.get("goal-agent.workspace-settings.save") as (input: unknown) => Promise<unknown>;
      await wsSave({ workspaceId: "wks_fresh", revision: selection.revision, values: { paused: true } });
      await new StateStore(root).write("goals", testCase.goal.id, testCase.goal);

      await expect(testCase.invoke(handled), testCase.name).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(createAgent, `${testCase.name} must not create an Agent`).not.toHaveBeenCalled();
    }
  });

  it("runs manual read-only RSI analysis for a non-Git Workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-non-git-"));
    const repo = await mkdtemp(join(tmpdir(), "boot-non-git-repo-"));
    const createAgent = vi.fn(async () => ({
      waitForFinish: async () => ({ status: "idle", lastMessage: JSON.stringify({ summary: "read-only review", opportunities: [], unavailable: [] }) }),
      archive: async () => undefined,
      refresh: async () => ({ agent: { status: "idle" } }),
    }));
    const nonGitPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ ...paseoWorkspace, workspaceDirectory: repo, projectRootPath: repo, projectKind: "non_git", gitRuntime: null }], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id, workspaceDirectory: repo, projectRootPath: repo, projectKind: "non_git", gitRuntime: null }) }),
      },
      agents: { create: createAgent },
    } as unknown as PaseoApi;
    const { handled, hooks, server } = countingHarness({
      stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" },
    });
    contribute(server);
    await hooks[0]({}, { paseo: nonGitPaseo });
    const select = handled.get("goal-agent.workspace.select") as (input: { workspaceId: string }) => Promise<unknown>;
    await select({ workspaceId: "wks_fresh" });

    const scan = handled.get("goal-agent.rsi.scan-now") as (input: { workspaceId: string; trigger: string }) => Promise<unknown>;
    await scan({ workspaceId: "wks_fresh", trigger: "manual" });

    expect(createAgent).toHaveBeenCalled();
    expect(await new StateStore(root).list("rsi-reports")).toContainEqual(expect.objectContaining({ workspaceId: "wks_fresh", status: "complete" }));
    expect(await new StateStore(root).list("goals")).toEqual([]);
  });

  it("rejects a manual scan for an unknown workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });

    const scan = handled.get("goal-agent.rsi.scan-now") as (input: { workspaceId: string; trigger: string }) => Promise<unknown>;
    await expect(scan({ workspaceId: "wks_unknown", trigger: "manual" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
