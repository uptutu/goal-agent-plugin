import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "./paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { GoalRecordSchema, GoalSpecSchema, type GoalRecord, type WorkflowRun } from "../shared/model";
import { Scheduler } from "./scheduler";
import { StateStore } from "./state/store";
import * as projectMigration from "./projects/migration";
import * as workspaceMigration from "./state/workspace-migration";
import { USER_FACING_LANGUAGE_CONTRACT } from "./prompts/user-facing";
import { PaseoExecutor } from "./execution/paseo";

type Hook = (input: unknown, context: { paseo: PaseoApi }) => Promise<void>;

function harness(
  values: Record<string, unknown>,
  read = async () => ({ status: "ready", values }),
) {
  const handled = new Map<string, (input: never, context: { paseo: PaseoApi }) => Promise<unknown>>();
  const hooks: Hook[] = [];
  const server = {
    registerSettings: () => ({ read }),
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

/**
 * The host's Project registry. The plugin's management boundary is the Project, so the list RPC
 * is driven from here — not from the Workspace list.
 */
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
  providers: {
    waitForReady: async () => ({ entries: [{ provider: "codex", label: "Codex", status: "ready", enabled: true, models: [{ id: "gpt-5.4", label: "GPT-5.4", isSelectable: true, isDefault: true }] }] }),
  },
  config: { get: async () => ({ config: { agentProfiles: [] } }) },
} as unknown as PaseoApi;

describe("project API registration at boot", () => {
  it("contributes project, migration, and RSI RPCs before boot", () => {
    const { handled, server } = harness({});
    contribute(server);
    expect([...handled.keys()]).toEqual(expect.arrayContaining([
      "goal-agent.projects.list",
      "goal-agent.project.select",
      "goal-agent.project-settings.read",
      "goal-agent.migration.status",
      "goal-agent.rsi.scan-now",
      "goal-agent.knowledge.search",
      "goal-agent.knowledge.memory.decision",
      "goal-agent.goal.delivery",
    ]));
  });

  it("selects and lists a Project on a fresh install with only stateDir", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ project: { scope: string; projectId: string; configured: boolean }; config: { repoPath: string; schemaVersion: number } }>;
    const selection = await select({ workspaceId: "project:v1:proj_1" });
    expect(selection.project.scope).toBe("project:v1:proj_1");
    expect(selection.project.projectId).toBe("proj_1");
    expect(selection.project.configured).toBe(true);
    expect(selection.config.repoPath).toBe("/repo");
    expect(selection.config.schemaVersion).toBe(3);

    const list = handled.get("goal-agent.projects.list") as (input: Record<string, never>) => Promise<{ projects: Array<{ scope: string; projectId: string; configured: boolean }> }>;
    const { projects } = await list({});
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ scope: "project:v1:proj_1", projectId: "proj_1", configured: true });
  });

  /**
   * A stale client that still sends a real Paseo Workspace ID must fail fast at the contract
   * boundary: the management scope is a Project scope, and a Workspace ID is never one.
   */
  it("rejects a real Workspace ID where a Project scope is required", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = harness({ stateDir: root, defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
    await expect(select({ workspaceId: "wks_fresh" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("serves knowledge and delivery history without an active Project or execution runtime", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-knowledge-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    const dispose = contribute(server);
    const unavailable = {
      ...paseo,
      projects: { list: async () => { throw new Error("host unavailable"); } },
    } as unknown as PaseoApi;
    const scope = "project:v1:history";
    const store = new StateStore(root);
    await store.write("goals", "history", GoalRecordSchema.parse({
      schemaVersion: 2, id: "history", workspaceId: scope, rawInput: "Saved goal",
      status: "blocked", createdAt: new Date().toISOString(),
    }));
    const search = handled.get("goal-agent.knowledge.search") as (input: { workspaceId: string }, context: { paseo: PaseoApi }) => Promise<{ selected: unknown[] }>;
    const report = handled.get("goal-agent.goal.delivery") as (input: { workspaceId: string; goalId: string }, context: { paseo: PaseoApi }) => Promise<{ goalId: string; deployment: { status: string } }>;
    try {
      expect(await search({ workspaceId: scope }, { paseo: unavailable })).toMatchObject({ selected: [] });
      expect(await report({ workspaceId: scope, goalId: "history" }, { paseo: unavailable })).toMatchObject({
        goalId: "history", deployment: { status: "not_run" },
      });
    } finally {
      await dispose();
    }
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

    // Saving settings reboots the services without contributing handlers again.
    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>) => Promise<{ revision: string; values: Record<string, unknown> }>;
    const current = await read({});
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await save({
      revision: current.revision,
      values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } },
    });

    for (const name of ["goal-agent.projects.list", "goal-agent.project.select", "goal-agent.project-settings.read", "goal-agent.project-settings.save", "goal-agent.migration.status", "goal-agent.migration.map-legacy-project", "goal-agent.rsi.scan-now", "goal-agent.rsi.opportunity.decision", "goal-agent.rsi.memory.purge", "goal-agent.rsi.skill.decision", "goal-agent.rsi.policy-suggestion.decision"]) {
      expect(counts.get(name), `${name} registered ${counts.get(name)} times`).toBe(1);
    }
    for (const name of ["goal-agent.knowledge.search", "goal-agent.knowledge.memory.decision", "goal-agent.goal.delivery"]) {
      expect(counts.get(name), `${name} registered ${counts.get(name)} times`).toBe(1);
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
      const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
      await select({ workspaceId: "project:v1:proj_1" });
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
      let deferProjects = false;
      let deferredCalls = 0;
      let activeResolves = 0;
      let maxActiveResolves = 0;
      const projectList = [
        paseoProject,
        { ...paseoProject, projectId: "proj_2", projectKey: "beta", projectDisplayName: "Beta project" },
      ];
      // The Scheduler resolves a *Project* through the host registry, so the deferred host call is
      // `projects.list` — the Project's own registry — and no longer a Workspace refresh.
      const listProjects = vi.fn(async () => {
        if (!deferProjects) return { projects: projectList };
        deferredCalls += 1;
        // Call 1 is the in-flight Scheduler tick; call 2 is the picker, which must keep answering
        // while the reboot is pending; every later call belongs to the reboot itself and may not
        // overlap the old tick.
        if (deferredCalls === 2) return { projects: projectList };
        activeResolves++;
        maxActiveResolves = Math.max(maxActiveResolves, activeResolves);
        if (deferredCalls === 1) await oldGate;
        else await newGate;
        activeResolves--;
        return { projects: projectList };
      });
      const listWorkspaces = vi.fn(async () => ({ entries: [paseoWorkspace], pageInfo: { nextCursor: null } }));
      const tickingPaseo = {
        workspaces: {
          list: listWorkspaces,
          ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id }) }),
        },
        projects: { list: listProjects },
      } as unknown as PaseoApi;
      const server = {
        registerSettings: () => ({ read: async () => ({ status: "ready", values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe", provider: "old/model" } } }) }),
        handle: (rpc: { name: string }, handler: (input: never, context: { paseo: PaseoApi }) => Promise<unknown>) => { handled.set(rpc.name, handler); },
        addHook: (_name: string, hook: Hook) => { hooks.push(hook); },
      } as unknown as PluginServerContext;

      contribute(server);
      await hooks[0]({}, { paseo: tickingPaseo });
      const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
      await select({ workspaceId: "project:v1:proj_1" });
      listProjects.mockClear();

      deferProjects = true;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(listProjects).toHaveBeenCalledTimes(1));

      const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ revision: string }>;
      const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<unknown>;
      const saving = save({ revision: (await read({}, { paseo: tickingPaseo })).revision, values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe", provider: "new/model" } } }, { paseo: tickingPaseo });
      let saveError: unknown;
      let saved = false;
      void saving.then(() => { saved = true; }, (error: unknown) => { saveError = error; });

      await vi.advanceTimersByTimeAsync(20);
      const { setTimeout: delay } = await import("node:timers/promises");
      await delay(50);
      expect(saveError).toBeUndefined();
      let listed: unknown;
      const listing = handled.get("goal-agent.projects.list")!({} as never, { paseo: tickingPaseo })
        .then((result) => { listed = result; });
      void listing.catch(() => {});
      await vi.waitFor(() => expect(listed).toMatchObject({
        projects: expect.arrayContaining([expect.objectContaining({ projectId: "proj_1", configured: true })]),
      }));
      // A second Project proves the new Host defaults apply to a *newly* bound Project; the first
      // one keeps the policy it was originally bound with.
      const selecting = select({ workspaceId: "project:v1:proj_2" });
      void selecting.catch(() => {});
      releaseOld();
      await vi.advanceTimersByTimeAsync(20);
      // The reboot only reaches the host after the old tick finished: had it started earlier, its
      // Project-registry call would have overlapped the old tick's.
      expect(maxActiveResolves, "the replacement tick must not start while the old tick is live").toBe(1);
      releaseNew();
      await vi.waitFor(() => {
        expect(saveError).toBeUndefined();
        expect(saved).toBe(true);
      });
      await saving;
      await expect(selecting).resolves.toMatchObject({ config: { provider: "new/model" } });
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      releaseOld?.();
      releaseNew?.();
      vi.useRealTimers();
    }
  });

  it("stops the failed scheduler before retrying startup on a workspace request", async () => {
    vi.useFakeTimers();
    const tick = vi.spyOn(Scheduler.prototype, "tick").mockRejectedValueOnce(new Error("Initial tick failed"))
      .mockResolvedValue(undefined);
    const root = await mkdtemp(join(tmpdir(), "boot-retry-"));
    const { handled, hooks, server } = harness({ stateDir: root, defaultBranch: "main" });
    const dispose = contribute(server);
    try {
      await expect(hooks[0]({}, { paseo })).rejects.toThrow("Initial tick failed");
      expect(vi.getTimerCount()).toBe(0);
      await expect(handled.get("goal-agent.projects.list")!({} as never, { paseo })).resolves.toMatchObject({
        projects: [expect.objectContaining({ projectId: "proj_1" })],
      });
      await vi.waitFor(() => {
        expect(tick).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(1);
      });
      await dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await dispose();
      tick.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("cold-daemon first call", () => {
  it("dispatches a workspace list as the very first RPC on a cold daemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-cold-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    const dispose = contribute(server);
    try {
      const name = "goal-agent.projects.list";
      const list = handled.get(name);
      if (!list) throw new Error(`Plugin goal-agent does not contribute RPC ${name}`);
      await expect(list({} as never, { paseo })).resolves.toMatchObject({
        projects: [expect.objectContaining({ projectId: "proj_1" })],
      });
    } finally {
      await dispose();
    }
  });

  it("boots when settings.read is the first call on a cold daemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-cold-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    contribute(server);

    const read = handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ values: Record<string, unknown> }>;
    const result = await read({}, { paseo });
    expect(result.values.stateDir).toBe(root);

    const list = handled.get("goal-agent.projects.list") as (input: Record<string, never>) => Promise<{ workspaces: Array<{ workspaceId: string }> }>;
    await expect(list({})).resolves.toMatchObject({ projects: [expect.objectContaining({ projectId: "proj_1" })] });
  });

  it("boots when settings.save is the first call on a fresh install", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-cold-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    contribute(server);

    // Save-first: no read or hook supplies SDK context before this call.
    const save = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<{ revision: string; values: Record<string, unknown> }>;
    const saved = await save({ revision: "stale", values: { stateDir: root, defaultBranch: "develop", workspaceDefaults: {} } }, { paseo })
      .catch((error: unknown) => error as Error);
    // A fresh install has no overlay, so "stale" genuinely is stale and the save is refused — but
    // the refusal must still have booted the plugin rather than wedging it.
    expect(String(saved)).toMatch(/reload before saving/);

    const list = handled.get("goal-agent.projects.list") as (input: Record<string, never>) => Promise<{ workspaces: Array<{ workspaceId: string }> }>;
    await expect(list({})).resolves.toMatchObject({ projects: [expect.objectContaining({ projectId: "proj_1" })] });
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

describe("booting through contributed RPCs", () => {
  it("serves workspace and RSI RPCs while the initial scheduler tick is still in progress", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    let releaseTick!: () => void;
    const heldTick = new Promise<void>((resolve) => { releaseTick = resolve; });
    const start = vi.spyOn(Scheduler.prototype, "start").mockReturnValue(heldTick);
    const { handled, hooks, server } = harness({ stateDir: root, defaultBranch: "main" });
    const dispose = contribute(server);
    let results: PromiseSettledResult<unknown>[] | undefined;
    const requests = Promise.allSettled([
      handled.get("goal-agent.projects.list")!({} as never, { paseo }),
      handled.get("goal-agent.rsi.scan-now")!({ workspaceId: "project:v1:proj_unknown", trigger: "manual" } as never, { paseo }),
    ]).then((result) => { results = result; });
    const booting = hooks[0]({}, { paseo });
    try {
      await vi.waitFor(() => {
        expect(start).toHaveBeenCalledOnce();
        expect(results).toEqual([
          { status: "fulfilled", value: { projects: [expect.objectContaining({ projectId: "proj_1" })] } },
          { status: "rejected", reason: expect.objectContaining({ code: "NOT_FOUND" }) },
        ]);
      });
    } finally {
      releaseTick();
      await Promise.allSettled([requests, booting]);
      await dispose();
      start.mockRestore();
    }
  });

  it("waits for boot before serving concurrent workspace, migration, and RSI calls", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, server } = harness({ stateDir: root, defaultBranch: "main" });
    const dispose = contribute(server);
    try {
      const context = { paseo };
      const result = await Promise.allSettled([
        handled.get("goal-agent.projects.list")!({} as never, context),
        handled.get("goal-agent.migration.status")!({} as never, context),
        handled.get("goal-agent.rsi.scan-now")!({ workspaceId: "project:v1:proj_unknown", trigger: "manual" } as never, context),
      ]);
      expect(result).toEqual([
        { status: "fulfilled", value: { projects: [expect.objectContaining({ projectId: "proj_1" })] } },
        { status: "fulfilled", value: expect.objectContaining({ unmapped: [] }) },
        { status: "rejected", reason: expect.objectContaining({ code: "NOT_FOUND" }) },
      ]);
    } finally {
      await dispose();
    }
  });

  it("retries a failed boot on the next workspace RPC", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const values = { stateDir: root, defaultBranch: "main" };
    const read = vi.fn(async () => ({ status: "ready", values })).mockRejectedValueOnce(new Error("Settings temporarily unavailable"));
    const { handled, server } = harness(values, read);
    const dispose = contribute(server);
    try {
      const list = handled.get("goal-agent.projects.list")!;
      await expect(list({} as never, { paseo })).rejects.toThrow("Settings temporarily unavailable");
      await expect(list({} as never, { paseo })).resolves.toMatchObject({
        projects: [expect.objectContaining({ projectId: "proj_1" })],
      });
    } finally {
      await dispose();
    }
  });

  it("reports the missing state directory through the workspace RPC", async () => {
    const { handled, server } = harness({ stateDir: "" });
    contribute(server);
    await expect(handled.get("goal-agent.projects.list")!({} as never, { paseo })).rejects.toMatchObject({
      code: "STATE_DIR_REQUIRED",
    });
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

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ config: { provider: string; automationMode: string } }>;
    const selection = await select({ workspaceId: "project:v1:proj_1" });
    expect(selection.config).toMatchObject({ provider: "other/model", automationMode: "observe" });
  });
});

describe("Workspace migration at boot", () => {
  it.each(["workspace", "project-scope"] as const)("blocks work after %s migration failure while preserving reads and recovery", async (stage) => {
    const root = await mkdtemp(join(tmpdir(), "boot-migration-failed-"));
    const migration = stage === "workspace"
      ? vi.spyOn(workspaceMigration, "migrateWorkspaceState")
      : vi.spyOn(projectMigration, "migrateToProjectScope");
    migration.mockRejectedValue(new Error("migration interrupted"));
    const start = vi.spyOn(Scheduler.prototype, "start").mockResolvedValue();
    const { handled, hooks, server } = harness({ stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } });
    const dispose = contribute(server);
    const context = {
      paseo: {
        ...paseo,
        projects: { list: async () => ({ projects: [{ ...paseoProject, projectRootPath: tmpdir() }] }) },
      } as unknown as PaseoApi,
    };
    const call = (name: string, input: unknown = {}) => handled.get(name)!(input as never, context);
    try {
      await hooks[0]({}, context);
      await call("goal-agent.project.select", { workspaceId: "project:v1:proj_1" });
      await expect(call("goal-agent.migration.status")).resolves.toMatchObject({ unmapped: [] });
      await expect(call("goal-agent.settings.read")).resolves.toHaveProperty("revision");
      await expect(call("goal-agent.snapshot", { workspaceId: "project:v1:proj_1" })).resolves.toMatchObject({ goals: [] });
      expect(start).not.toHaveBeenCalled();
      await expect(call("goal-agent.goal.create", { workspaceId: "project:v1:proj_1", rawInput: "blocked" })).rejects.toThrow(/migration/i);
      await expect(call("goal-agent.rsi.scan-now", { workspaceId: "project:v1:proj_1", trigger: "manual" })).rejects.toThrow(/migration/i);
      migration.mockRestore();
      const current = await call("goal-agent.settings.read") as { revision: string };
      await call("goal-agent.settings.save", { revision: current.revision, values: { stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe" } } });
      expect(start).toHaveBeenCalledOnce();
      await expect(call("goal-agent.goal.create", { workspaceId: "project:v1:proj_1", rawInput: "recovered" })).resolves.toMatchObject({ rawInput: "recovered" });
    } finally {
      await dispose();
      migration.mockRestore();
      start.mockRestore();
    }
  });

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

    expect(await store.read<{ workspaceId?: string; schemaVersion: number }>("goals", "goal_a")).toMatchObject({ workspaceId: "project:v1:proj_1", schemaVersion: 2, projectId: "project_1" });
    const status = handled.get("goal-agent.migration.status") as (input: Record<string, never>) => Promise<{ revision: string; mapped: Record<string, string>; unmapped: string[] }>;
    const result = await status({});
    expect(result.mapped).toMatchObject({ project_1: "project:v1:proj_1" });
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

    const map = handled.get("goal-agent.migration.map-legacy-project") as (input: { legacyProjectId: string; scope: string; revision: string }) => Promise<{ mapped: Record<string, string>; unmapped: string[] }>;
    // Mapping requires a bound Project: the registry binding is the proof the host resolved it.
    await expect(map({ legacyProjectId: "project_1", scope: "project:v1:proj_unbound", revision: before.revision })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
    await select({ workspaceId: "project:v1:proj_1" });
    const mapped = await map({ legacyProjectId: "project_1", scope: "project:v1:proj_1", revision: before.revision });

    expect(mapped.mapped).toMatchObject({ project_1: "project:v1:proj_1" });
    expect(mapped.unmapped).toEqual([]);
    expect(await store.read<{ workspaceId?: string }>("goals", "goal_a")).toMatchObject({ workspaceId: "project:v1:proj_1" });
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
      projects: { list: async () => { throw new Error("paseo offline"); } },
    } as unknown as PaseoApi;
    const { handled, hooks, server } = harness({ stateDir: root, repoPath: "", defaultBranch: "main" });
    contribute(server);
    await hooks[0]({}, { paseo: offline });

    // Boot completed: the Workspace API answers (degraded) and the migration left an audit trail.
    expect([...handled.keys()]).toContain("goal-agent.projects.list");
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
    expect((await status({})).mapped).toMatchObject({ project_1: "project:v1:proj_1" });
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

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: "project:v1:proj_1" });
    const wsSave = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await wsSave({ workspaceId: "project:v1:proj_1", revision: selection.revision, values: { rsiPolicy: { enabled: true, maxRisk: "medium", allowedPaths: ["src/"] } } });

    const read = handled.get("goal-agent.snapshot") as (input: { workspaceId: string }, context: { paseo: PaseoApi }) => Promise<{ rsiPolicy: { enabled: boolean; maxRisk: string; allowedPaths: string[] } }>;
    const snapshot = await read({ workspaceId: "project:v1:proj_1" }, { paseo });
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

  it("wires run authorization into the real executor and rejects a superseded attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-run-authorization-"));
    await mkdir(join(root, "docs"));
    await Promise.all([
      writeFile(join(root, "AGENTS.md"), "workflow"),
      writeFile(join(root, "LESSONS.md"), "lessons"),
      writeFile(join(root, "docs/code-standards.md"), "standards"),
    ]);
    const { handled, hooks, server } = countingHarness({
      ...hostValues(root),
      workspaceDefaults: {
        provider: "codex/gpt-5.4", automationMode: "auto-low-risk", nightlyTime: "03:00",
        timezone: "UTC", vetoWindowMinutes: 0, mergeMethod: "squash", rsiCooldownMinutes: 60,
      },
    });
    const runGatePaseo = {
      ...paseo,
      projects: { list: async () => ({ projects: [{ ...paseoProject, projectRootPath: root }] }) },
      workspaces: {
        ...paseo.workspaces,
        list: async () => ({ entries: [{ ...paseoWorkspace, workspaceDirectory: root, projectRootPath: root }], pageInfo: { nextCursor: null } }),
        create: vi.fn(async () => ({
          id: "execution_ws", directory: root,
          agents: { create: vi.fn(async () => ({ id: "agent", refresh: async () => ({ agent: { status: "idle" } }), archive: vi.fn() })) },
        })),
      },
    } as unknown as PaseoApi;
    const dispose = contribute(server);
    let store: StateStore | undefined;
    let authorize: ((goalId: string, runId: string) => Promise<void>) | undefined;
    let checkedSuperseded!: () => void;
    const supersededChecked = new Promise<void>(resolve => { checkedSuperseded = resolve; });
    const resume = vi.spyOn(PaseoExecutor.prototype, "resumeRun").mockImplementation(async function (this: PaseoExecutor, goal, run) {
      authorize = (this as unknown as {
        options: { assertMayContinue?: (goalId: string, runId: string) => Promise<void> };
      }).options.assertMayContinue;
      if (!authorize || !store) throw new Error("The runtime did not wire run authorization");
      await authorize(goal.id, run.id);
      await store.write("runs", "newer_attempt", {
        ...run, id: "newer_attempt", attempt: run.attempt + 1, status: "running", finishedAt: undefined,
      });
      await expect(authorize(goal.id, run.id)).rejects.toMatchObject({ code: "GOAL_CHANGED" });
      checkedSuperseded();
      return { status: "error", workspaceId: run.workspaceId ?? "execution_ws", agentId: "agent", error: "superseded" };
    });
    try {
      const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }, context: { paseo: PaseoApi }) => Promise<unknown>;
      await select({ workspaceId: "project:v1:proj_1" }, { paseo: runGatePaseo });
      store = new StateStore(root);
      const goal = GoalRecordSchema.parse({
        schemaVersion: 2, id: "goal_run_gate", workspaceId: "project:v1:proj_1", status: "running",
        rawInput: "Continue", specHash: "spec_run_gate",
        spec: GoalSpecSchema.parse({
          title: "Continue", problem: "Interrupted", desiredOutcome: "Finish", nonGoals: [], users: [],
          constraints: [], acceptanceCriteria: [{ id: "ac1", description: "Finish", kind: "objective_gate" }],
          allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
        }),
        createdAt: "2026-12-03T00:00:00.000Z",
      });
      await store.write("goals", goal.id, goal);
      await store.write("runs", "current_attempt", {
        schemaVersion: 1, id: "current_attempt", goalId: goal.id, attempt: 1, status: "running",
        currentStep: "implement", startedAt: "2026-12-03T00:00:00.000Z",
        specHash: goal.specHash, ownerWorkspaceId: goal.workspaceId, agentIds: [], plan: [],
      } satisfies WorkflowRun);
      const settingsRead = handled.get("goal-agent.settings.read") as (input: Record<string, never>, context: { paseo: PaseoApi }) => Promise<{ revision: string }>;
      const settingsSave = handled.get("goal-agent.settings.save") as (input: { revision: string; values: Record<string, unknown> }, context: { paseo: PaseoApi }) => Promise<unknown>;
      const settings = await settingsRead({}, { paseo: runGatePaseo });
      await settingsSave({
        revision: settings.revision,
        values: {
          stateDir: root,
          defaultBranch: "main",
          workspaceDefaults: {
            provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk",
            nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 0, mergeMethod: "squash",
            rsiCooldownMinutes: 60, rsiPolicy: {},
          },
        },
      }, { paseo: runGatePaseo });
      await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce(), { timeout: 1_000 });
      await supersededChecked;
    } finally {
      resume.mockRestore();
      await dispose();
    }
  }, 10_000);

  it("rejects retry-delivery through the actual RPC when required acceptance evidence is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-recovery-evidence-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo: {
      ...paseo,
      projects: { ...paseo.projects, list: async () => ({ projects: [{ ...paseoProject, projectRootPath: root }] }) },
    } as unknown as PaseoApi });
    const scope = "project:v1:proj_1";
    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: scope });
    const save = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await save({ workspaceId: scope, revision: selection.revision, values: { automationMode: "propose" } });

    const store = new StateStore(root);
    const spec = GoalSpecSchema.parse({
      title: "Export", problem: "Missing export", desiredOutcome: "CSV",
      nonGoals: [], users: [], constraints: [], allowedPaths: [], forbiddenPaths: [],
      requiredEvidence: ["test"], manualApprovalTriggers: [],
      acceptanceCriteria: [{
        id: "ac1", description: "Tests pass", kind: "objective_gate", command: ["npm", "test"],
      }],
    });
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2, id: "goal_recovery_evidence", workspaceId: scope, status: "failed",
      rawInput: "Export", spec, specHash: "current-spec", createdAt: "2026-12-03T00:00:00.000Z",
    });
    const headSha = "a".repeat(40);
    await store.write("goals", goal.id, goal);
    await store.write("runs", "source", {
      schemaVersion: 1, id: "source", goalId: goal.id, attempt: 1, status: "failed", currentStep: "pr",
      startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z",
      specHash: goal.specHash, headSha, baseSha: "b".repeat(40), worktreePath: root,
      verificationEvidenceIds: ["review"],
    });
    await store.write("effects", "push", {
      schemaVersion: 1, id: "push", goalId: goal.id, kind: "push", status: "confirmed", sha: headSha,
    });
    await store.write("evidence", "review", {
      schemaVersion: 1, id: "review", goalId: goal.id, runId: "source", kind: "review", label: "Independent review",
      status: "passed", summary: "review passed", observedSha: headSha, required: true, createdAt: "2026-12-03T00:05:00.000Z",
    });
    const recover = handled.get("goal-agent.goal.recover") as (input: {
      workspaceId: string; goalId: string; action: "retry-delivery"; requestId: string; sourceRunId: string;
    }) => Promise<unknown>;

    await expect(recover({
      workspaceId: scope, goalId: goal.id, action: "retry-delivery", requestId: "missing_acceptance", sourceRunId: "source",
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(await store.read<GoalRecord>("goals", goal.id)).not.toHaveProperty("recoveryRequest");
  });

  it("rejects goal.create for a paused workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: "project:v1:proj_1" });
    const wsSave = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await wsSave({ workspaceId: "project:v1:proj_1", revision: selection.revision, values: { paused: true } });

    const create = handled.get("goal-agent.goal.create") as (input: { workspaceId: string; rawInput: string }) => Promise<unknown>;
    await expect(create({ workspaceId: "project:v1:proj_1", rawInput: "Ship it" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("keeps a Project active while its only session is archiving", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    const archivedPaseo = {
      ...paseo,
      workspaces: {
        list: async () => ({ entries: [{ ...paseoWorkspace, id: "wks_arch", archivingAt: "2026-01-01T00:00:00.000Z" }], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id, archivingAt: "2026-01-01T00:00:00.000Z" }) }),
      },
      projects: { list: async () => ({ projects: [{ ...paseoProject, projectRootPath: tmpdir() }] }) },
    } as unknown as PaseoApi;
    await hooks[0]({}, { paseo: archivedPaseo });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
    const selection = await select({ workspaceId: "project:v1:proj_1" });
    expect(selection).toMatchObject({ project: { status: "active", available: true } });
    const create = handled.get("goal-agent.goal.create") as (input: { workspaceId: string; rawInput: string }) => Promise<unknown>;
    await expect(create({ workspaceId: "project:v1:proj_1", rawInput: "Ship it" })).resolves.toBeDefined();
  });

  it("blocks new work when the host changes the root without a new selection", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-root-change-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    const dispose = contribute(server);
    let projectRootPath = tmpdir();
    const context = {
      paseo: {
        ...paseo,
        projects: { list: async () => ({ projects: [{ ...paseoProject, projectRootPath }] }) },
      } as unknown as PaseoApi,
    };
    const call = (name: string, input: unknown = {}) => handled.get(name)!(input as never, context);
    try {
      await hooks[0]({}, context);
      await call("goal-agent.project.select", { workspaceId: "project:v1:proj_1" });
      await expect(call("goal-agent.goal.create", { workspaceId: "project:v1:proj_1", rawInput: "before move" })).resolves.toBeDefined();
      projectRootPath = root;
      await expect(call("goal-agent.goal.create", { workspaceId: "project:v1:proj_1", rawInput: "after move" })).rejects.toThrow(/directory changed/i);
      await expect(call("goal-agent.rsi.scan-now", { workspaceId: "project:v1:proj_1", trigger: "manual" })).rejects.toThrow(/directory changed/i);
      await expect(call("goal-agent.snapshot", { workspaceId: "project:v1:proj_1" })).resolves.toMatchObject({ goals: [expect.objectContaining({ rawInput: "before move" })] });
    } finally {
      await dispose();
    }
  });

  it.each(["custom/model/4", "automatic"])("retries blocked clarification with %s while preserving answers and rejecting duplicate calls", async (requestedProvider) => {
    const root = await mkdtemp(join(tmpdir(), "boot-clarification-retry-"));
    const { handled, hooks, server } = countingHarness({
      ...hostValues(root),
      workspaceDefaults: { provider: "custom/model/4", automationMode: "propose" },
    });
    const createAgent = vi.fn(async () => ({
      id: "retry-agent",
      waitForFinish: async () => ({
        status: "idle",
        lastMessage: JSON.stringify({
          kind: "proposal",
          restatement: "Add the requested export",
          assumptions: [],
          spec: {
            title: "Export", problem: "No export", desiredOutcome: "CSV export",
            nonGoals: [], users: [], constraints: [],
            acceptanceCriteria: [{ id: "ac1", description: "CSV can be exported", kind: "objective_gate", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
            allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
          },
        }),
      }),
      archive: async () => undefined,
      refresh: async () => ({ agent: { status: "idle" } }),
    }));
    const retryPaseo = {
      ...paseo,
      providers: { waitForReady: async () => ({ entries: [{ provider: "custom", label: "My agent", status: "ready", enabled: true, models: [{ id: "model/4", label: "Model 4" }] }] }) },
      projects: { list: async () => ({ projects: [{ ...paseoProject, projectRootPath: root }] }) },
      workspaces: { ...paseo.workspaces, list: async () => ({ entries: [{ ...paseoWorkspace, workspaceDirectory: root, projectRootPath: root }], pageInfo: { nextCursor: null } }) },
      agents: { create: createAgent },
    } as unknown as PaseoApi;
    contribute(server);
    await hooks[0]({}, { paseo: retryPaseo });
    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }, context: { paseo: PaseoApi }) => Promise<unknown>;
    await select({ workspaceId: "project:v1:proj_1" }, { paseo: retryPaseo });
    const store = new StateStore(root);
    const questionnaire = {
      schemaVersion: 1 as const,
      questions: [{
        id: "q1", title: "Format?", firstPrinciples: "Interoperability", decisionImpact: "Changes output", kind: "single" as const,
        options: [{ id: "csv", label: "CSV", benefits: "Simple", costs: "None", risks: "None" }, { id: "json", label: "JSON", benefits: "Typed", costs: "None", risks: "None" }],
        recommendedOptionId: "csv", recommendationReason: "Common format", reversibility: "easy" as const, required: true,
      }],
    };
    await store.write("goals", "goal_retry", GoalRecordSchema.parse({
      schemaVersion: 2, id: "goal_retry", workspaceId: "project:v1:proj_1", status: "blocked", resumeStatus: "clarifying",
      blockedReason: "Provider unavailable", clarificationPhase: "blocked", rawInput: "Add export", createdAt: "2026-12-02T00:00:00.000Z",
      provider: "missing/legacy",
      questionnaire, questionnaireAnswers: [{ questionId: "q1", selectedOptionIds: ["json"], customResponse: "JSON", skipped: false }],
    }));
    const retry = handled.get("goal-agent.goal.retry-clarification") as (input: { workspaceId: string; goalId: string; provider: string }, context: { paseo: PaseoApi }) => Promise<GoalRecord>;
    await expect(retry({ workspaceId: "project:v1:proj_1", goalId: "goal_retry", provider: "missing/model" }, { paseo: retryPaseo })).rejects.toThrow(/unavailable/);
    expect(await store.read("goals", "goal_retry")).toMatchObject({ status: "blocked", provider: "missing/legacy" });
    expect(createAgent).not.toHaveBeenCalled();
    const first = retry({ workspaceId: "project:v1:proj_1", goalId: "goal_retry", provider: requestedProvider }, { paseo: retryPaseo });
    const second = retry({ workspaceId: "project:v1:proj_1", goalId: "goal_retry", provider: requestedProvider }, { paseo: retryPaseo });
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((result) => result.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: expect.stringMatching(/INVALID_TRANSITION|GOAL_CHANGED/) }) }),
    ]);
    const completed = results.find((result) => result.status === "fulfilled");
    expect(completed).toBeDefined();
    if (completed?.status !== "fulfilled") throw new Error("One clarification retry must complete");
    const result = completed.value;
    // The retry answers as soon as the run is claimed; the proposal lands in the background.
    expect(result).toMatchObject({
      status: "clarifying",
      clarificationPhase: "understanding",
      questionnaireAnswers: [{ questionId: "q1", selectedOptionIds: ["json"] }],
      revision: 2,
    });
    expect(result.provider).toBe(requestedProvider === "automatic" ? undefined : requestedProvider);
    expect(result.blockedReason).toBeUndefined();
    expect(result.resumeStatus).toBeUndefined();
    await vi.waitFor(async () => expect(await store.read("goals", "goal_retry")).toMatchObject({
      status: "awaiting-confirmation",
      clarificationPhase: "ready",
      questionnaireAnswers: [{ questionId: "q1", selectedOptionIds: ["json"] }],
      revision: 3,
    }));
    expect(createAgent).toHaveBeenCalledOnce();
    expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ provider: "custom/model/4" }) }));
    expect(createAgent.mock.calls[0]).toEqual([expect.objectContaining({ prompt: expect.stringContaining("JSON") })]);
    const settled = await store.read<GoalRecord>("goals", "goal_retry");
    expect(settled?.provider).toBe(requestedProvider === "automatic" ? undefined : requestedProvider);
    expect(settled?.blockedReason).toBeUndefined();
    expect(settled?.resumeStatus).toBeUndefined();
  });

  it("rejects clarification retry across Project ownership and while paused or observing", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-clarification-retry-gates-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });
    const selection = await (handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>)({ workspaceId: "project:v1:proj_1" });
    const store = new StateStore(root);
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2, id: "goal_retry_gate", workspaceId: "project:v1:proj_1", status: "blocked",
      resumeStatus: "clarifying", blockedReason: "Provider unavailable", clarificationPhase: "blocked",
      rawInput: "Add export", createdAt: "2026-12-02T00:00:00.000Z",
    });
    await store.write("goals", goal.id, goal);
    const approveRisk = handled.get("goal-agent.goal.approve-risk") as (input: { workspaceId: string; goalId: string; decision: string; reason: string }) => Promise<unknown>;
    await expect(approveRisk({ workspaceId: goal.workspaceId!, goalId: goal.id, decision: "approve", reason: "Try again" })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    const retry = handled.get("goal-agent.goal.retry-clarification") as (input: { workspaceId: string; goalId: string; provider: string }) => Promise<unknown>;
    await expect(retry({ workspaceId: "project:v1:other", goalId: goal.id, provider: "codex/gpt-5.4" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(retry({ workspaceId: goal.workspaceId!, goalId: goal.id, provider: "codex/gpt-5.4" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const save = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await save({ workspaceId: goal.workspaceId!, revision: selection.revision, values: { automationMode: "propose", paused: true } });
    await expect(retry({ workspaceId: goal.workspaceId!, goalId: goal.id, provider: "codex/gpt-5.4" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("legacy resume RPC cannot bypass recovery run bindings", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-legacy-resume-binding-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });
    await (handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>)({
      workspaceId: "project:v1:proj_1",
    });

    const store = new StateStore(root);
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2,
      id: "goal_legacy_resume",
      workspaceId: "project:v1:proj_1",
      status: "paused",
      resumeStatus: "running",
      rawInput: "Continue only through recovery",
      specHash: "current-spec",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    await store.write("goals", goal.id, goal);
    await store.write("runs", "old-run", {
      id: "old-run",
      goalId: goal.id,
      attempt: 1,
      status: "failed",
      specHash: "stale-spec",
      currentStep: "implement",
      startedAt: "2026-12-03T00:00:00.000Z",
      finishedAt: "2026-12-03T00:01:00.000Z",
    });

    const action = handled.get("goal-agent.goal.action") as (input: {
      workspaceId: string;
      goalId: string;
      action: "resume";
    }) => Promise<GoalRecord>;
    await expect(action({ workspaceId: goal.workspaceId!, goalId: goal.id, action: "resume" }))
      .rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "paused", resumeStatus: "running" });
  });

  it("risk approval records a decision without bypassing recovery bindings", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-risk-approval-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });
    await (handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>)({
      workspaceId: "project:v1:proj_1",
    });

    const store = new StateStore(root);
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2,
      id: "goal_risk_binding",
      workspaceId: "project:v1:proj_1",
      status: "blocked",
      resumeStatus: "running",
      rawInput: "Continue only with the confirmed specification",
      specHash: "current-spec",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    const lock = {
      executionId: "old-run",
      goalId: goal.id,
      step: "run",
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      status: "confirmed",
    };
    await store.write("goals", goal.id, goal);
    await store.write("runs", "old-run", {
      id: "old-run",
      goalId: goal.id,
      attempt: 1,
      status: "failed",
      specHash: "stale-spec",
      currentStep: "implement",
      startedAt: "2026-12-03T00:00:00.000Z",
      finishedAt: "2026-12-03T00:01:00.000Z",
    });
    await store.write("locks", goal.id, lock);

    const approveRisk = handled.get("goal-agent.goal.approve-risk") as (input: {
      workspaceId: string;
      goalId: string;
      decision: "approve" | "reject";
      reason: string;
    }) => Promise<GoalRecord>;
    const approved = await approveRisk({
      workspaceId: goal.workspaceId!,
      goalId: goal.id,
      decision: "approve",
      reason: "Reviewed risk",
    });

    expect(approved).toMatchObject({
      status: "blocked",
      resumeStatus: "running",
      riskApproval: { decision: "approve", reason: "Reviewed risk" },
    });
    expect(await store.read("locks", goal.id)).toEqual(lock);
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "blocked" });
  });

  it("rejects approving an RSI opportunity on a paused workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });

    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
    const selection = await select({ workspaceId: "project:v1:proj_1" });
    const store = new StateStore(root);
    await store.write("opportunities", "o1", {
      schemaVersion: 1, id: "o1", workspaceId: "project:v1:proj_1", dimension: "logic", type: "logic",
      title: "Fix", summary: "Bug", status: "proposed", evidence: [{ kind: "test", ref: "t", summary: "repro" }],
      acceptance: [], suggestedAcceptance: [], paths: ["src/x.ts"], risk: "low", confidence: 0.8, value: 0.8,
      urgency: 0.5, effort: 0.3, goalAlignment: 0.8, dependencies: [], evidenceAt: "2026-12-01T00:00:00.000Z",
      fingerprint: "fp", createdBy: "goal-agent", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const wsSave = handled.get("goal-agent.project-settings.save") as (input: { workspaceId: string; revision: string; values: Record<string, unknown> }) => Promise<unknown>;
    await wsSave({ workspaceId: "project:v1:proj_1", revision: selection.revision, values: { paused: true } });

    const decide = handled.get("goal-agent.rsi.opportunity.decision") as (input: { workspaceId: string; opportunityId: string; decision: string; reason: string }) => Promise<unknown>;
    await expect(decide({ workspaceId: "project:v1:proj_1", opportunityId: "o1", decision: "approve", reason: "aligned" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // The paused gate runs before the transition: the opportunity is untouched and no Goal exists.
    expect(await store.read<{ status: string }>("opportunities", "o1")).toMatchObject({ status: "proposed" });
    expect(await store.list("goals")).toHaveLength(0);

    // Reject stays available on a paused Workspace for recovery.
    await expect(decide({ workspaceId: "project:v1:proj_1", opportunityId: "o1", decision: "reject", reason: "not aligned" })).resolves.toMatchObject({ status: "rejected" });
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
    const cases: Array<{ name: string; goal: GoalRecord; invoke: (handled: ReturnType<typeof countingHarness>["handled"]) => Promise<unknown>; resolves?: boolean }> = [
      {
        name: "answer",
        goal: GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_answer", workspaceId: "project:v1:proj_1", status: "clarifying", rawInput: "Clarify", createdAt: "2026-12-01T00:00:00.000Z", clarificationPhase: "answering" }),
        invoke: (handled) => (handled.get("goal-agent.goal.answer") as (input: unknown) => Promise<unknown>)({ workspaceId: "project:v1:proj_1", goalId: "goal_answer", answer: "Keep it small" }),
      },
      {
        name: "questionnaire",
        goal: GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_questionnaire", workspaceId: "project:v1:proj_1", status: "clarifying", rawInput: "Clarify", createdAt: "2026-12-01T00:00:00.000Z", questionnaire, questionnaireAnswers: answers, clarificationPhase: "answering" }),
        invoke: (handled) => (handled.get("goal-agent.goal.questionnaire") as (input: unknown) => Promise<unknown>)({ workspaceId: "project:v1:proj_1", goalId: "goal_questionnaire", answers }),
      },
      {
        name: "risk approval",
        goal: GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_risk", workspaceId: "project:v1:proj_1", status: "blocked", resumeStatus: "clarifying", rawInput: "Clarify", createdAt: "2026-12-01T00:00:00.000Z", questionnaire, questionnaireAnswers: answers, clarificationPhase: "answering" }),
        invoke: (handled) => (handled.get("goal-agent.goal.approve-risk") as (input: unknown) => Promise<unknown>)({ workspaceId: "project:v1:proj_1", goalId: "goal_risk", decision: "approve", reason: "Reviewed" }),
        resolves: true,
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
      const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<{ revision: string }>;
      const selection = await select({ workspaceId: "project:v1:proj_1" });
      const wsSave = handled.get("goal-agent.project-settings.save") as (input: unknown) => Promise<unknown>;
      await wsSave({ workspaceId: "project:v1:proj_1", revision: selection.revision, values: { paused: true } });
      await new StateStore(root).write("goals", testCase.goal.id, testCase.goal);

      if (testCase.resolves) {
        await expect(testCase.invoke(handled), testCase.name).resolves.toMatchObject({
          status: "blocked",
          riskApproval: { decision: "approve", reason: "Reviewed" },
        });
      } else {
        await expect(testCase.invoke(handled), testCase.name).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      expect(createAgent, `${testCase.name} must not create an Agent`).not.toHaveBeenCalled();
    }
  });

  it.each(["read-only", "unavailable", "discovery-error"])("gates manual RSI analysis on a verified provider mode (%s)", async mode => {
    const root = await mkdtemp(join(tmpdir(), "boot-non-git-"));
    const repo = await mkdtemp(join(tmpdir(), "boot-non-git-repo-"));
    const createAgent = vi.fn(async () => ({
      waitForFinish: async () => ({ status: "idle", lastMessage: JSON.stringify({ summary: "read-only review", opportunities: [], unavailable: [] }) }),
      archive: async () => undefined,
      refresh: async () => ({ agent: { status: "idle" } }),
    }));
    const nonGitPaseo = {
      ...paseo,
      workspaces: {
        list: async () => ({ entries: [{ ...paseoWorkspace, workspaceDirectory: repo, projectRootPath: repo, projectKind: "non_git", gitRuntime: null }], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({ refresh: async () => ({ ...paseoWorkspace, id, workspaceDirectory: repo, projectRootPath: repo, projectKind: "non_git", gitRuntime: null }) }),
      },
      projects: { list: async () => ({ projects: [{ ...paseoProject, projectRootPath: repo, projectKind: "non_git" }] }) },
      providers: {
        ...paseo.providers,
        listModes: async () => {
          if (mode === "discovery-error") throw new Error("catalog unavailable");
          return { modes: [{ id: mode === "read-only" ? mode : "standard", label: "Provider mode" }] };
        },
      },
      config: { get: async () => ({ config: { agentProfiles: [{
        provider: "codex", model: "gpt-5.4", modeId: "standard", options: { sandbox: "danger-full-access" },
        toolPolicy: { preapproved: [{ kind: "mcp", server: "fixture", tool: "write" }] },
      }] } }) },
      agents: { create: createAgent },
    } as unknown as PaseoApi;
    const { handled, hooks, server } = countingHarness({
      stateDir: root, defaultBranch: "main", workspaceDefaults: { automationMode: "observe", rsiCooldownMinutes: 90 },
    });
    contribute(server);
    await hooks[0]({}, { paseo: nonGitPaseo });
    const select = handled.get("goal-agent.project.select") as (input: { workspaceId: string }) => Promise<unknown>;
    await select({ workspaceId: "project:v1:proj_1" });

    const scan = handled.get("goal-agent.rsi.scan-now") as (input: { workspaceId: string; trigger: string }) => Promise<unknown>;
    await scan({ workspaceId: "project:v1:proj_1", trigger: "manual" });

    if (mode === "read-only") {
      expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ config: { provider: "codex/gpt-5.4", modeId: "read-only" } }));
      expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining(USER_FACING_LANGUAGE_CONTRACT) }));
    } else {
      expect(createAgent).not.toHaveBeenCalled();
    }
    const state = new StateStore(root);
    const [report] = await state.list<{ workspaceId: string; nextScanAt: string; status: string; finishedAt: string }>("rsi-reports");
    expect(report).toMatchObject({ workspaceId: "project:v1:proj_1", status: mode === "read-only" ? "complete" : "failed" });
    const [cycle] = await state.list<{ nextScanAt: string }>("rsi-cycles");
    expect(report.nextScanAt).toBe(cycle.nextScanAt);
    const expectedDelay = mode === "read-only" ? 90 * 60_000 : 60 * 60_000;
    expect(Math.abs(Date.parse(report.nextScanAt) - Date.parse(report.finishedAt) - expectedDelay)).toBeLessThan(5_000);
    expect(await state.list("goals")).toEqual([]);
  });

  it("rejects a manual scan for an unknown workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "boot-ws-"));
    const { handled, hooks, server } = countingHarness(hostValues(root));
    contribute(server);
    await hooks[0]({}, { paseo });

    const scan = handled.get("goal-agent.rsi.scan-now") as (input: { workspaceId: string; trigger: string }) => Promise<unknown>;
    await expect(scan({ workspaceId: "project:v1:proj_unknown", trigger: "manual" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
