import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import { GoalRecordSchema, type GoalRecord } from "../../shared/model";
import { ProjectDefaultsSchema, projectScope, type ProjectConfig } from "../../shared/project";
import { mapLegacyProjectRpc, migrationStatusRpc } from "../../shared/migration-rpc";
import { StateStore } from "../state/store";
import type { WorkspaceMigrationReport } from "../state/workspace-migration";
import { mapLegacyProjectHandler, migrationStatus, registerMigrationApi, type MigrationApiServices } from "./migration-api";

const FIXED = "2026-12-01T00:00:00.000Z";

function boundConfig(scope: string): ProjectConfig {
  return {
    schemaVersion: 3, scope, projectId: "proj_1", repoPath: `/shared/${scope}`, kind: "git",
    baseBranch: "main", bindingVersion: 1, boundAt: FIXED, lastSeenAt: FIXED,
    ...ProjectDefaultsSchema.parse({}), paused: false, conflictReason: null,
  };
}

function journal(overrides: Partial<WorkspaceMigrationReport> = {}): WorkspaceMigrationReport {
  return {
    schemaVersion: 1, revision: "rev_1", startedAt: FIXED, finishedAt: FIXED,
    mapped: { project_1: projectScope("proj_1") }, unmapped: ["project_2"],
    candidates: { project_2: [projectScope("proj_x"), projectScope("proj_y")] },
    manual: {}, changedGoals: 2, changed: {}, rekeyed: [], backupDir: null, ...overrides,
  };
}

async function storeWith(record: WorkspaceMigrationReport | null): Promise<StateStore> {
  const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-migration-api-")));
  if (record) await store.write("meta", "workspace-migration", record);
  return store;
}

function services(store: StateStore, overrides: Partial<MigrationApiServices> = {}): MigrationApiServices {
  return {
    store,
    // Only the Projects that were actually bound resolve; anything else is NOT_FOUND.
    registry: { get: vi.fn(async (id: string) => (id === projectScope("proj_1") || id === projectScope("proj_y") ? boundConfig(id) : null)) },
    ...overrides,
  };
}

describe("migrationStatus", () => {
  it("projects the journal onto the RPC output shape", async () => {
    const store = await storeWith(journal());
    const status = await migrationStatus(services(store));

    expect(migrationStatusRpc.output.safeParse(status).success).toBe(true);
    expect(status).toEqual({
      revision: "rev_1", mapped: { project_1: projectScope("proj_1") }, unmapped: ["project_2"],
      changedGoals: 2, unowned: [], owners: { [projectScope("proj_1")]: "project_1" },
    });
  });

  it("returns an empty status when no migration has run", async () => {
    const store = await storeWith(null);
    const status = await migrationStatus(services(store));

    expect(status).toEqual({ revision: "", mapped: {}, unmapped: [], changedGoals: 0, unowned: [], owners: {} });
  });

  it("includes manual-only ghost owners alongside derived mappings", async () => {
    const store = await storeWith(journal({ manual: { ghost: projectScope("proj_ghost") } }));
    const status = await migrationStatus(services(store));
    expect(status.owners).toEqual({ [projectScope("proj_ghost")]: "ghost", [projectScope("proj_1")]: "project_1" });
  });

  it("surfaces unowned records even before a migration journal exists", async () => {
    const store = await storeWith(null);
    await store.write("approvals", "a_legacy", { id: "a_legacy", title: "Legacy approval", status: "pending" });
    const status = await migrationStatus(services(store));
    expect(status).toMatchObject({ revision: "", unowned: [{ id: "a_legacy", title: "Legacy approval", status: "pending", kind: "approval", collection: "approvals" }] });
  });

  it("surfaces ownerless Legacy Goals, RSI records, and project memory as read-only summaries", async () => {
    const store = await storeWith(journal({ unmapped: [] }));
    await store.write("goals", "goal_legacy", GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_legacy", projectId: "project_legacy", status: "merged", rawInput: "Legacy Goal", createdAt: FIXED }));
    await store.write("goals", "goal_owned", GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_owned", workspaceId: projectScope("proj_1"), status: "running", rawInput: "Owned Goal", createdAt: FIXED }));
    await store.write("rsi-reports", "report_legacy", { id: "report_legacy", projectId: "project_legacy", trigger: "weekly", status: "complete" });
    await store.write("opportunities", "opportunity_legacy", { id: "opportunity_legacy", projectId: "project_legacy", title: "Legacy opportunity", status: "proposed" });
    await store.write("memories", "memory_legacy", { id: "memory_legacy", scope: "project", projectId: "project_legacy", rule: "Legacy rule", status: "active" });
    await store.write("memories", "memory_global", { id: "memory_global", scope: "global", rule: "Host rule", status: "active" });

    const status = await migrationStatus(services(store));

    expect(status.unowned).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "goal_legacy", kind: "goal", title: "Legacy Goal", status: "merged" }),
      expect.objectContaining({ id: "report_legacy", kind: "rsi", status: "complete" }),
      expect.objectContaining({ id: "opportunity_legacy", kind: "rsi", title: "Legacy opportunity", status: "proposed" }),
      expect.objectContaining({ id: "memory_legacy", kind: "memory", title: "Legacy rule", status: "active" }),
    ]));
    expect(status.unowned).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "goal_owned" })]));
    expect(status.unowned).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "memory_global" })]));
    expect(await store.read("goals", "goal_legacy")).not.toHaveProperty("workspaceId");
  });

  it("surfaces unowned proposals and approvals as read-only summaries without assigning them", async () => {
    const store = await storeWith(journal({ unmapped: [] }));
    await store.write("proposals", "p_legacy", { id: "p_legacy", projectId: "project_1", status: "pending-approval", proposal: { title: "Legacy proposal" } });
    await store.write("proposals", "p_owned", { id: "p_owned", workspaceId: projectScope("proj_1"), status: "pending-approval", proposal: { title: "Owned proposal" } });
    await store.write("approvals", "a_legacy", { id: "a_legacy", title: "Legacy approval", status: "pending" });
    await store.write("approvals", "a_owned", { id: "a_owned", workspaceId: projectScope("proj_1"), title: "Owned approval", status: "pending" });
    const status = await migrationStatus(services(store));
    expect(status.unowned).toEqual([
      { id: "a_legacy", title: "Legacy approval", status: "pending", kind: "approval", collection: "approvals" },
      { id: "p_legacy", title: "Legacy proposal", status: "pending-approval", kind: "proposal", collection: "proposals" },
    ]);
    expect(await store.read("proposals", "p_legacy")).not.toHaveProperty("workspaceId");
    expect(await store.read("approvals", "a_legacy")).not.toHaveProperty("workspaceId");
  });
});

describe("mapLegacyProjectHandler", () => {
  async function mappable() {
    const store = await storeWith(journal());
    const goal = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_b", projectId: "project_2", status: "merged", rawInput: "goal b", createdAt: FIXED });
    await store.write("goals", goal.id, goal);
    await store.write("projects", "project_2", { id: "project_2", repoPath: "/shared", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "observe", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 });
    return store;
  }

  it("maps an unmapped legacy project and returns the refreshed status", async () => {
    const store = await mappable();
    const result = await mapLegacyProjectHandler(services(store), { legacyProjectId: "project_2", scope: projectScope("proj_y"), revision: "rev_1" });

    expect(mapLegacyProjectRpc.output.safeParse(result).success).toBe(true);
    expect(result.mapped).toMatchObject({ project_1: projectScope("proj_1"), project_2: projectScope("proj_y") });
    expect(result.owners).toMatchObject({ [projectScope("proj_1")]: "project_1", [projectScope("proj_y")]: "project_2" });
    expect(result.unmapped).not.toContain("project_2");
    expect(result.revision).not.toBe("rev_1");
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBe(projectScope("proj_y"));
  });

  it("rejects a stale journal revision without writing", async () => {
    const store = await mappable();
    await expect(mapLegacyProjectHandler(services(store), { legacyProjectId: "project_2", scope: projectScope("proj_y"), revision: "rev_0" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBeUndefined();
  });

  it("rejects a project scope that was never bound through the registry", async () => {
    const store = await mappable();
    await expect(mapLegacyProjectHandler(services(store), { legacyProjectId: "project_2", scope: projectScope("proj_unbound"), revision: "rev_1" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects mapping onto a project another legacy project already owns (F3)", async () => {
    const store = await mappable();
    // `proj_1` already owns `project_1` per the journal; one owner per Project.
    await expect(mapLegacyProjectHandler(services(store), { legacyProjectId: "project_2", scope: projectScope("proj_1"), revision: "rev_1" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBeUndefined();
  });

  it("rejects mapping a legacy project that is not listed as unmapped", async () => {
    const store = await mappable();
    await expect(mapLegacyProjectHandler(services(store), { legacyProjectId: "project_1", scope: projectScope("proj_y"), revision: "rev_1" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("refuses to map before any migration journal exists", async () => {
    const store = await storeWith(null);
    await expect(mapLegacyProjectHandler(services(store), { legacyProjectId: "project_2", scope: projectScope("proj_y"), revision: "" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("registerMigrationApi", () => {
  it("registers both handlers and resolves services lazily per call", async () => {
    const store = await storeWith(journal());
    const handled = new Map<string, (input: never) => Promise<unknown>>();
    const server = { handle: (rpc: { name: string }, handler: (input: never) => Promise<unknown>) => { handled.set(rpc.name, handler); } } as unknown as PluginServerContext;
    const resolve = vi.fn(async () => services(store));

    registerMigrationApi(server, resolve);

    expect([...handled.keys()]).toEqual([migrationStatusRpc.name, mapLegacyProjectRpc.name]);
    expect(resolve).not.toHaveBeenCalled();
    const status = await handled.get(migrationStatusRpc.name)!({} as never);
    expect(status).toMatchObject({ revision: "rev_1" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
