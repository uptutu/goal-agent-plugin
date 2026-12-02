import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { PaseoApi } from "../paseo-types";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { WorkspaceConfigSchema, type WorkspaceConfig } from "../../shared/workspace";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import {
  buildWorkspaceProjectMap,
  configConflict,
  migrateToProjectScope,
  projectScopeConflicts,
  rekeyForScope,
} from "./migration";

const FIXED = "2026-12-01T00:00:00.000Z";

function workspaceConfig(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return WorkspaceConfigSchema.parse({
    schemaVersion: 2,
    workspaceId: "wks_a",
    paseoProjectId: "proj_a",
    repoPath: "/repo",
    baseBranch: "main",
    bindingVersion: 1,
    boundAt: FIXED,
    lastSeenAt: FIXED,
    ...overrides,
  });
}

function paseoWith(entries: Array<{ id: string; projectId: string }>): PaseoApi {
  return {
    projects: {
      list: async () => ({
        projects: [...new Set(entries.map((entry) => entry.projectId))].map((projectId) => ({
          projectId, projectDisplayName: projectId, projectRootPath: "/host/project-root", projectKind: "git",
        })),
      }),
    },
    workspaces: {
      list: async () => ({
        entries: entries.map((entry) => ({ id: entry.id, projectId: entry.projectId, background: false, archivingAt: null })),
        pageInfo: { nextCursor: null },
      }),
    },
  } as unknown as PaseoApi;
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "project-scope-"));
  return { root, store: new StateStore(root) };
}

describe("Workspace to Project mapping", () => {
  it("maps a Workspace through the host's own project id", () => {
    const { mapped, orphans } = buildWorkspaceProjectMap([{ id: "wks_a", projectId: "proj_a" }], []);
    expect(mapped).toEqual({ wks_a: projectScope("proj_a") });
    expect(orphans).toEqual([]);
  });

  it("maps an archived Workspace through the project id the host stored at bind time", () => {
    const { mapped, orphans } = buildWorkspaceProjectMap([], [workspaceConfig({ workspaceId: "wks_archived" })]);
    expect(mapped).toEqual({ wks_archived: projectScope("proj_a") });
    expect(orphans).toEqual([]);
  });

  it("keeps a Workspace whose host and stored project ids disagree as an orphan", () => {
    const { mapped, orphans } = buildWorkspaceProjectMap(
      [{ id: "wks_a", projectId: "proj_new" }],
      [workspaceConfig({ workspaceId: "wks_a", paseoProjectId: "proj_old" })],
    );
    expect(mapped).toEqual({});
    expect(orphans).toEqual(["wks_a"]);
  });

  it("reports the scopes more than one old Workspace claimed", () => {
    const conflicts = projectScopeConflicts({ wks_a: projectScope("proj_a"), wks_b: projectScope("proj_a") });
    expect(conflicts).toEqual({ [projectScope("proj_a")]: ["wks_a", "wks_b"] });
  });

  it("detects the policy fields that make two configurations a conflict", () => {
    const a = workspaceConfig({ workspaceId: "wks_a" });
    const b = workspaceConfig({ workspaceId: "wks_b" });
    expect(configConflict(a, b)).toBeNull();
    expect(configConflict(a, workspaceConfig({ workspaceId: "wks_b", automationMode: "observe" }))).toBe("automationMode");
    expect(configConflict(a, workspaceConfig({ workspaceId: "wks_b", baseBranch: "develop" }))).toBe("baseBranch");
  });

  it("re-keys a record whose filename embeds the old owner's digest", () => {
    const key = `nightly_${workspaceStateKey("wks_a")}-2026-12-01`;
    expect(rekeyForScope(key, "wks_a", projectScope("proj_a"))).toBe(`nightly_${workspaceStateKey(projectScope("proj_a"))}-2026-12-01`);
    expect(rekeyForScope("unrelated", "wks_a", projectScope("proj_a"))).toBeNull();
  });
});

describe("Project-scope migration", () => {
  it("re-owns the records of the Workspace era and keeps a backup", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig());
    await store.write("goals", "goal_a", { id: "goal_a", workspaceId: "wks_a", title: "Goal" });
    await store.write("runs", "run_a", { id: "run_a", goalId: "goal_a", ownerWorkspaceId: "wks_a", workspaceId: "wks_ephemeral" });

    const report = await migrateToProjectScope({ store, paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }]), root, now: () => FIXED });

    expect(report.mapped).toEqual({ wks_a: projectScope("proj_a") });
    expect(await store.read<{ workspaceId?: string }>("goals", "goal_a")).toMatchObject({ workspaceId: projectScope("proj_a") });
    // The run context is untouched: `run.workspaceId` is the ephemeral Paseo Workspace the agent
    // executed in, not the management scope.
    expect(await store.read<{ ownerWorkspaceId?: string; workspaceId?: string }>("runs", "run_a")).toMatchObject({
      ownerWorkspaceId: projectScope("proj_a"),
      workspaceId: "wks_ephemeral",
    });
    expect(report.backupDir).toBeTruthy();
    const backups = (await readdir(join(root, ".."))).filter((name) => name.startsWith("project-scope-") && name.includes("-backup-"));
    expect(backups.length).toBeGreaterThan(0);
    await rm(join(root, "..", report.backupDir!), { recursive: true, force: true });
  });

  it("is idempotent: a second run changes nothing and takes no new backup", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig());
    await store.write("goals", "goal_a", { id: "goal_a", workspaceId: "wks_a" });

    const first = await migrateToProjectScope({ store, paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }]), root, now: () => FIXED });
    const second = await migrateToProjectScope({ store, paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }]), root, now: () => FIXED });

    expect(first.changed["goals"]).toBe(1);
    expect(second.changed["goals"]).toBeUndefined();
    expect(second.revision).toBe(first.revision);
    expect(second.backupDir).toBe(first.backupDir);
    if (first.backupDir) await rm(join(root, "..", first.backupDir), { recursive: true, force: true });
  });

  it("keeps an unplaceable Workspace's records read-only and reports it as an orphan", async () => {
    const { root, store } = await workspace();
    await store.write("goals", "goal_orphan", { id: "goal_orphan", workspaceId: "wks_unknown" });

    const report = await migrateToProjectScope({ store, paseo: paseoWith([]), root, now: () => FIXED });

    expect(report.mapped).toEqual({});
    // The record keeps its old owner: it stays readable, and it is never silently re-owned.
    expect(await store.read<{ workspaceId?: string }>("goals", "goal_orphan")).toMatchObject({ workspaceId: "wks_unknown" });
  });

  it("reports a known Workspace whose Project cannot be determined as an orphan", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig({ workspaceId: "wks_a", paseoProjectId: "proj_old" }));

    // The host moved the Workspace to another Project after it was bound: the two disagree, so the
    // migration must not guess and leaves the Workspace an orphan.
    const report = await migrateToProjectScope({
      store,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_new" }]),
      root,
      now: () => FIXED,
    });

    expect(report.orphans).toEqual(["wks_a"]);
    expect(report.mapped).toEqual({});
  });

  it("pauses a Project whose two old Workspaces disagree about policy, and keeps both originals", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig({ workspaceId: "wks_a", automationMode: "auto-low-risk" }));
    await store.write("workspace-configs", workspaceStateKey("wks_b"), workspaceConfig({ workspaceId: "wks_b", automationMode: "observe" }));

    const report = await migrateToProjectScope({
      store,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }, { id: "wks_b", projectId: "proj_a" }]),
      root,
      now: () => FIXED,
    });

    expect(report.conflicts[projectScope("proj_a")]).toEqual(["wks_a", "wks_b"]);
    const config = await store.read<ProjectConfig>("project-configs", workspaceStateKey(projectScope("proj_a")));
    expect(config).toMatchObject({ paused: true, conflictReason: expect.stringContaining("automationMode") });
    // Both original configurations are still there: nothing is silently overwritten.
    expect(await store.read("workspace-configs", workspaceStateKey("wks_a"))).toBeTruthy();
    expect(await store.read("workspace-configs", workspaceStateKey("wks_b"))).toBeTruthy();
  });

  it("merges two agreeing Workspaces of one Project into a single configuration", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig({ workspaceId: "wks_a" }));
    await store.write("workspace-configs", workspaceStateKey("wks_b"), workspaceConfig({ workspaceId: "wks_b", repoPath: "/repo" }));

    const report = await migrateToProjectScope({
      store,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }, { id: "wks_b", projectId: "proj_a" }]),
      root,
      now: () => FIXED,
    });

    // Both Workspaces claimed the same Project, so the journal lists them; their policies agree,
    // so the Project is *not* paused.
    expect(report.conflicts).toEqual({ [projectScope("proj_a")]: ["wks_a", "wks_b"] });
    const config = await store.read<ProjectConfig>("project-configs", workspaceStateKey(projectScope("proj_a")));
    expect(config).toMatchObject({ paused: false, conflictReason: null, repoPath: "/host/project-root" });
    expect(ProjectConfigSchema.safeParse(config).success).toBe(true);
  });

  it("de-duplicates a global memory's project provenance so one Project counts once", async () => {
    const { root, store } = await workspace();
    await store.write("memories", "mem_a", { id: "mem_a", scope: "global", workspaceId: "wks_a", projects: ["wks_a", "wks_b"], rule: "Keep it small" });

    await migrateToProjectScope({
      store,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }, { id: "wks_b", projectId: "proj_a" }]),
      root,
      now: () => FIXED,
    });

    const memory = await store.read<{ projects?: string[]; workspaceId?: string }>("memories", "mem_a");
    // Two sessions of one Project are one Project: the provenance is de-duplicated.
    expect(memory?.projects).toEqual([projectScope("proj_a")]);
  });

  it("re-owns a project memory and de-duplicates its provenance by Project", async () => {
    const { root, store } = await workspace();
    await store.write("memories", "mem_b", { id: "mem_b", scope: "project", workspaceId: "wks_a", projects: ["wks_a", "wks_b"], rule: "Keep it small" });

    await migrateToProjectScope({
      store,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }, { id: "wks_b", projectId: "proj_a" }]),
      root,
      now: () => FIXED,
    });

    const memory = await store.read<{ projects?: string[]; workspaceId?: string }>("memories", "mem_b");
    expect(memory?.workspaceId).toBe(projectScope("proj_a"));
    expect(memory?.projects).toEqual([projectScope("proj_a")]);
  });

  it("migrates external global memory provenance and backs up that store", async () => {
    const { root, store } = await workspace();
    const globalRoot = await mkdtemp(join(tmpdir(), "project-global-memory-"));
    const globalStore = new StateStore(globalRoot);
    await globalStore.write("memories", "global_a", {
      id: "global_a", scope: "global", projects: ["wks_a", "wks_b"], rule: "Keep it small",
    });

    const report = await migrateToProjectScope({
      store, globalStore,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }, { id: "wks_b", projectId: "proj_a" }]),
      root, now: () => FIXED,
    });

    expect(await globalStore.read<{ projects: string[] }>("memories", "global_a")).toMatchObject({
      projects: [projectScope("proj_a")],
    });
    const globalJournal = await store.read<{ backupDir: string }>("meta", "project-scope-migration-global-backup");
    expect(globalJournal?.backupDir).toContain("backup-");
    expect(report.changed["global-memories"]).toBe(1);
    await rm(globalJournal!.backupDir, { recursive: true, force: true });
  });

  it("moves old-owner RSI schedules once and preserves the latest due markers", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig());
    const oldKey = workspaceStateKey("wks_a");
    const newKey = workspaceStateKey(projectScope("proj_a"));
    await store.write("rsi-schedule", oldKey, { lastWeekly: "2026-W49", lastDeepReviewAt: "2026-11-30T00:00:00.000Z" });
    await store.write("rsi-schedule", newKey, { lastWeekly: "2026-W48", lastSecurityScan: "2026-12-02" });

    await migrateToProjectScope({ store, paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }]), root, now: () => FIXED });
    const second = await migrateToProjectScope({ store, paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }]), root, now: () => FIXED });

    expect(await store.read("rsi-schedule", newKey)).toEqual({
      lastWeekly: "2026-W49",
      lastDeepReviewAt: "2026-11-30T00:00:00.000Z",
      lastSecurityScan: "2026-12-02",
    });
    expect(await store.read("rsi-schedule", oldKey)).toBeNull();
    expect(second.changed["rsi-schedule"]).toBeUndefined();
  });

  it("merges colliding nightly locks into one active project lock", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig());
    await store.write("workspace-configs", workspaceStateKey("wks_b"), workspaceConfig({ workspaceId: "wks_b" }));
    const target = `${workspaceStateKey(projectScope("proj_a"))}-2026-12-02`;
    const runningSource = `${workspaceStateKey("wks_a")}-2026-12-02`;
    const confirmedSource = `${workspaceStateKey("wks_b")}-2026-12-02`;
    await store.write("nightly-locks", runningSource, {
      id: runningSource, workspaceId: "wks_a", status: "running", startedAt: "2026-12-02T01:00:00.000Z",
    });
    await store.write("nightly-locks", confirmedSource, {
      id: confirmedSource, workspaceId: "wks_b", status: "confirmed", completedAt: "2026-12-02T02:00:00.000Z",
    });

    await migrateToProjectScope({
      store,
      paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }, { id: "wks_b", projectId: "proj_a" }]),
      root, now: () => FIXED,
    });

    expect(await store.read("nightly-locks", target)).toMatchObject({
      id: target, workspaceId: projectScope("proj_a"), status: "running",
    });
    expect(await store.read("nightly-locks", runningSource)).toBeNull();
    expect(await store.read("nightly-locks", confirmedSource)).toBeNull();
  });

  it("preserves an existing project config across repeated startup migration", async () => {
    const { root, store } = await workspace();
    await store.write("workspace-configs", workspaceStateKey("wks_a"), workspaceConfig({ automationMode: "observe" }));
    const configKey = workspaceStateKey(projectScope("proj_a"));
    const saved = ProjectConfigSchema.parse({
      schemaVersion: 3, scope: projectScope("proj_a"), projectId: "proj_a",
      repoPath: "/host/project-root", kind: "git", baseBranch: "trunk",
      bindingVersion: 1, boundAt: FIXED, lastSeenAt: FIXED,
      provider: "saved/provider", automationMode: "propose", paused: false, conflictReason: null,
    });
    await store.write("project-configs", configKey, saved);

    await migrateToProjectScope({ store, paseo: paseoWith([{ id: "wks_a", projectId: "proj_a" }]), root, defaultBranch: "main", now: () => FIXED });

    expect(await store.read("project-configs", configKey)).toEqual(saved);
  });
});
