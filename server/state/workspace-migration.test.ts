import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi, PaseoWorkspace } from "@getpaseo/client";

import { GoalRecordSchema, goalOwnerId, type GoalRecord } from "../../shared/model";
import { WorkspaceDefaultsSchema, type WorkspaceConfig } from "../../shared/workspace";
import { workspaceStateKey } from "../workspaces/key";
import { readSnapshot } from "../snapshot";
import { StateStore } from "./store";
import { mapLegacyProject, migrateWorkspaceState, migrationOwnerId, workspaceOwners, type WorkspaceMigrationReport } from "./workspace-migration";

const FIXED = "2026-12-01T00:00:00.000Z";

function workspace(overrides: Partial<PaseoWorkspace> = {}): PaseoWorkspace {
  return {
    id: "wks_a",
    projectId: "proj_1",
    projectDisplayName: "Alpha",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "alpha",
    title: "Alpha",
    archivingAt: null,
    status: "done",
    background: false,
    gitRuntime: { currentBranch: "main" },
    ...overrides,
  } as unknown as PaseoWorkspace;
}

/** Paseo double that pages exactly like the daemon and records its list options. */
function paseoWith(pages: PaseoWorkspace[][]) {
  const list = vi.fn(async (options: { includeBackground?: boolean; page?: { cursor?: string } }) => {
    const index = options.page?.cursor ? Number(options.page.cursor) : 0;
    const entries = pages[index] ?? [];
    const nextCursor = index + 1 < pages.length ? String(index + 1) : null;
    return { entries, pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor != null } };
  });
  return { paseo: { workspaces: { list, ref: vi.fn() } } as unknown as PaseoApi, list };
}

function legacyGoal(id: string, projectId: string, overrides: Record<string, unknown> = {}): GoalRecord {
  return GoalRecordSchema.parse({
    schemaVersion: 1, id, projectId, status: "merged", rawInput: `goal ${id}`,
    createdAt: FIXED, mergedAt: FIXED, mergedSha: "a".repeat(40), ...overrides,
  });
}

async function legacyProject(store: StateStore, id: string, repoPath: string): Promise<void> {
  await store.write("projects", id, {
    id, repoPath, defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default",
    automationMode: "auto-low-risk", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60,
    mergeMethod: "squash", rsiCooldownMinutes: 60,
  });
}

async function freshStore(): Promise<{ store: StateStore; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "goal-migrate-ws-"));
  return { store: new StateStore(root), root };
}

/** A Workspace already bound through the registry; manual mapping requires one. */
function boundConfigFor(workspaceId: string): WorkspaceConfig {
  return {
    schemaVersion: 2, workspaceId, paseoProjectId: "proj_1", repoPath: `/shared/${workspaceId}`,
    baseBranch: "main", bindingVersion: 1, boundAt: FIXED, lastSeenAt: FIXED,
    ...WorkspaceDefaultsSchema.parse({}), paused: false,
  };
}

describe("migrateWorkspaceState", () => {
  it("automaps one exact match and backfills records", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const goalA = legacyGoal("goal_a", "project_1");
    await store.write("goals", goalA.id, goalA);
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped["project_1"]).toBe("wks_a");
    expect((await store.read<GoalRecord>("goals", goalA.id))?.workspaceId).toBe("wks_a");
  });

  it("does not guess when zero or multiple workspaces match", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const goalA = legacyGoal("goal_a", "project_1");
    await store.write("goals", goalA.id, goalA);
    // Two sibling worktrees share `projectRootPath`, so the legacy repoPath matches both.
    const { paseo } = paseoWith([[
      workspace({ id: "wks_a", workspaceDirectory: "/repo/wt-a", projectRootPath: "/repo" }),
      workspace({ id: "wks_b", workspaceDirectory: "/repo/wt-b", projectRootPath: "/repo" }),
    ]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.unmapped).toContain("project_1");
    const stored = await store.read<GoalRecord>("goals", goalA.id);
    expect(stored?.workspaceId).toBeUndefined();
    expect(stored?.schemaVersion).toBe(1);
  });

  it("leaves a legacy project unmapped when no workspace matches", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/elsewhere");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo", projectRootPath: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped).toEqual({});
    expect(report.unmapped).toContain("project_1");
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBeUndefined();
  });

  it("is idempotent and preserves a journal", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const second = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(second.changedGoals).toBe(0);
    expect(await store.read("meta", "workspace-migration")).not.toBeNull();
    expect(second.mapped["project_1"]).toBe("wks_a");
  });

  it("copies the state directory to a sibling backup before writing", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.backupDir).toBeTruthy();
    const backed = JSON.parse(await readFile(join(report.backupDir!, "goals", "goal_a.json"), "utf8"));
    // The backup holds the pre-migration bytes, so the mapping is reversible.
    expect(backed.workspaceId).toBeUndefined();
    expect(backed.schemaVersion).toBe(1);
  });

  it("preserves the last backup path on a no-op rerun without taking another backup", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const first = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const second = await migrateWorkspaceState({ store, paseo, root, now: () => "2026-12-02T00:00:00.000Z" });

    expect(first.backupDir).toBeTruthy();
    expect(second.backupDir).toBe(first.backupDir);
    expect(second.changed).toEqual({});
  });

  it("keeps an applied automatic mapping when the matching Workspace directory changes", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const firstPaseo = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo", projectRootPath: "/repo" })]]);
    const first = await migrateWorkspaceState({ store, paseo: firstPaseo.paseo, root, now: () => FIXED });
    expect(first).toMatchObject({ mapped: { project_1: "wks_a" }, automatic: { project_1: "wks_a" } });

    const movedPaseo = paseoWith([[workspace({ id: "wks_b", workspaceDirectory: "/repo", projectRootPath: "/repo" })]]);
    const second = await migrateWorkspaceState({ store, paseo: movedPaseo.paseo, root, now: () => "2026-12-02T00:00:00.000Z" });

    expect(second.mapped).toEqual({ project_1: "wks_a" });
    expect(second.automatic).toEqual({ project_1: "wks_a" });
    expect(second.unmapped).toEqual([]);
    expect(await store.read<GoalRecord>("goals", "goal_a")).toMatchObject({ workspaceId: "wks_a" });
  });

  it("does not reassign a Workspace already held by a persisted automatic mapping", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    await migrateWorkspaceState({ store, paseo: paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo", projectRootPath: "/repo" })]]).paseo, root, now: () => FIXED });

    await legacyProject(store, "project_2", "/other");
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_2"));
    const changed = paseoWith([[
      workspace({ id: "wks_a", workspaceDirectory: "/other", projectRootPath: "/other" }),
      workspace({ id: "wks_b", workspaceDirectory: "/repo", projectRootPath: "/repo" }),
    ]]);
    const second = await migrateWorkspaceState({ store, paseo: changed.paseo, root, now: () => "2026-12-02T00:00:00.000Z" });

    expect(second.mapped).toEqual({ project_1: "wks_a" });
    expect(second.unmapped).toEqual(["project_2"]);
    expect(await store.read<GoalRecord>("goals", "goal_b")).not.toHaveProperty("workspaceId");
  });

  it("serializes manual mappings so two decisions cannot share one journal revision", async () => {
    const { store, root } = await freshStore();
    const journal: WorkspaceMigrationReport = {
      schemaVersion: 1, revision: "rev_1", startedAt: FIXED, finishedAt: FIXED,
      mapped: {}, unmapped: ["project_1", "project_2"], candidates: {}, manual: {},
      changedGoals: 0, changed: {}, rekeyed: [], backupDir: null,
    };
    await store.write("meta", "workspace-migration", journal);
    await legacyProject(store, "project_1", "/one");
    await legacyProject(store, "project_2", "/two");
    await store.write("goals", "goal_1", legacyGoal("goal_1", "project_1"));
    await store.write("goals", "goal_2", legacyGoal("goal_2", "project_2"));
    const registry = { get: async (id: string) => id.startsWith("wks_") ? boundConfigFor(id) : null };

    const results = await Promise.allSettled([
      mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_a", revision: "rev_1", now: () => FIXED }),
      mapLegacyProject({ store, registry, legacyProjectId: "project_2", workspaceId: "wks_b", revision: "rev_1", now: () => FIXED }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ status: "rejected", reason: { code: "INVALID_INPUT" } });
    const stored = await store.read<WorkspaceMigrationReport>("meta", "workspace-migration");
    expect(Object.keys(stored?.manual ?? {})).toHaveLength(1);
    expect(Object.keys(stored?.mapped ?? {})).toHaveLength(1);
    expect(root).toBe(store.root);
  });

  it("pages every non-background workspace", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo/second");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo, list } = paseoWith([
      [workspace({ id: "wks_a", workspaceDirectory: "/repo/first", projectRootPath: "/repo/first" })],
      [workspace({ id: "wks_b", workspaceDirectory: "/repo/second", projectRootPath: "/repo/second" })],
    ]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped["project_1"]).toBe("wks_b");
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0][0]).toMatchObject({ includeBackground: false });
  });

  it("never maps a background workspace even when its directory matches", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    // A host that ignores `includeBackground` must still not produce a background mapping.
    const { paseo } = paseoWith([[workspace({ id: "wks_bg", workspaceDirectory: "/repo", background: true })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped).toEqual({});
    expect(report.unmapped).toContain("project_1");
  });

  it("prefers an exact workspaceDirectory match over projectRootPath siblings", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[
      workspace({ id: "wks_main", workspaceDirectory: "/repo", projectRootPath: "/repo" }),
      workspace({ id: "wks_wt", workspaceDirectory: "/repo/wt", projectRootPath: "/repo" }),
    ]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped["project_1"]).toBe("wks_main");
  });

  it("backfills every workspace-owned collection and the goal-owned rows", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const goal = legacyGoal("goal_a", "project_1");
    await store.write("goals", goal.id, goal);
    await store.write("rsi-reports", "r1", { schemaVersion: 1, id: "r1", projectId: "project_1", trigger: "manual", status: "complete", startedAt: FIXED, finishedAt: FIXED });
    await store.write("opportunities", "o1", { schemaVersion: 1, id: "o1", projectId: "project_1", dimension: "logic", type: "logic", title: "t", summary: "s", status: "discovered", evidence: [{ kind: "test", ref: "t", summary: "s" }], confidence: 0.5, value: 0.5, urgency: 0.5, effort: 0.5, goalAlignment: 0.5, evidenceAt: FIXED, fingerprint: "fp", createdAt: FIXED, updatedAt: FIXED });
    await store.write("memories", "m1", { schemaVersion: 1, id: "m1", scope: "project", projectId: "project_1", rule: "r", reason: "why", projects: ["project_1"], createdAt: FIXED, updatedAt: FIXED });
    await store.write("skill-proposals", "s1", { schemaVersion: 1, id: "s1", projectId: "project_1", sourceMemoryIds: ["m1"], title: "t", rationale: "r", content: "c", status: "awaiting-approval", createdAt: FIXED, updatedAt: FIXED });
    await store.write("policy-suggestions", "ps1", { schemaVersion: 1, id: "ps1", projectId: "project_1", metricEvidence: [], proposedChange: {}, expectedImpact: "x", risk: "low", status: "proposed", createdAt: FIXED, updatedAt: FIXED });
    await store.write("lessons", "l1", { schemaVersion: 1, id: "l1", projectId: "project_1", rule: "r", reason: "why" });
    await store.write("runs", "run_1", { schemaVersion: 1, id: "run_1", goalId: "goal_a", attempt: 1, status: "merged", startedAt: FIXED, currentStep: "merge" });
    await store.write("effects", "goal_a-pr", { schemaVersion: 1, id: "goal_a-pr", goalId: "goal_a", kind: "pr", status: "confirmed" });
    await store.write("locks", "goal_a", { executionId: "e1", goalId: "goal_a", step: "run", leaseExpiresAt: FIXED, status: "confirmed" });
    await store.appendEvent({ schemaVersion: 1, id: "ev1", at: FIXED, actor: "goal-agent", action: "rsi.scan", result: "ok", details: { projectId: "project_1" } });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    for (const [collection, id] of [["rsi-reports", "r1"], ["opportunities", "o1"], ["memories", "m1"], ["skill-proposals", "s1"], ["policy-suggestions", "ps1"], ["lessons", "l1"]] as const) {
      expect(await store.read<{ workspaceId?: string; projectId?: string }>(collection, id), `${collection}/${id}`).toMatchObject({ workspaceId: "wks_a", projectId: "project_1" });
    }
    expect(await store.read<{ projects: string[] }>("memories", "m1")).toMatchObject({ projects: ["wks_a"] });
    expect(await store.read<{ ownerWorkspaceId?: string }>("runs", "run_1")).toMatchObject({ ownerWorkspaceId: "wks_a" });
    expect(await store.read<{ workspaceId?: string }>("effects", "goal_a-pr")).toMatchObject({ workspaceId: "wks_a" });
    expect(await store.read<{ workspaceId?: string }>("locks", "goal_a")).toMatchObject({ workspaceId: "wks_a" });
    expect(await store.read<{ details: Record<string, unknown> }>("events", "ev1")).toMatchObject({ details: { workspaceId: "wks_a", projectId: "project_1" } });
  });

  it("collapses memory provenance when a legacy project maps to a workspace", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("memories", "m1", { schemaVersion: 1, id: "m1", scope: "project", projectId: "project_1", rule: "r", reason: "why", projects: ["project_1", "project_1"], createdAt: FIXED, updatedAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("memories", "m1")).toMatchObject({ workspaceId: "wks_a", projects: ["wks_a"] });
  });

  it("refuses a many-to-one automatic mapping and leaves both projects unmapped (F2)", async () => {
    const { store, root } = await freshStore();
    // Two legacy projects over one directory both match the single Workspace. A Workspace may own
    // at most one legacy project, so neither is mapped — merging two histories is an operator call.
    await legacyProject(store, "project_1", "/repo");
    await legacyProject(store, "project_2", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_2"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped).toEqual({});
    expect(report.unmapped).toEqual(["project_1", "project_2"]);
    expect(report.candidates["project_1"]).toEqual(["wks_a"]);
    expect(report.candidates["project_2"]).toEqual(["wks_a"]);
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBeUndefined();
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBeUndefined();
  });

  it("preserves a conflicting source record, backfills its owner, and journals the conflict (F2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    // The migrated target key is already occupied by a Workspace-era record.
    const key = workspaceStateKey("wks_a");
    await store.write("nightly", `${key}-2026-11-30`, { id: `${key}-2026-11-30`, workspaceId: "wks_a", dateKey: "2026-11-30", summary: "workspace era", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("nightly", "project_1-2026-11-30", { id: "project_1-2026-11-30", projectId: "project_1", dateKey: "2026-11-30", summary: "legacy era", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    // Non-destructive: neither record is lost, and the source becomes discoverable in the scoped
    // snapshot because its `workspaceId` is backfilled in place.
    expect(await store.read("nightly", `${key}-2026-11-30`)).toMatchObject({ summary: "workspace era", workspaceId: "wks_a" });
    expect(await store.read("nightly", "project_1-2026-11-30")).toMatchObject({ summary: "legacy era", workspaceId: "wks_a", projectId: "project_1" });
    expect(report.conflicts).toContainEqual({ collection: "nightly", from: "project_1-2026-11-30", to: `${key}-2026-11-30` });
  });

  it("keeps a conflict-preserved record discoverable in the scoped snapshot (F2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const key = workspaceStateKey("wks_a");
    await store.write("nightly", `${key}-2026-11-30`, { id: `${key}-2026-11-30`, workspaceId: "wks_a", dateKey: "2026-11-30", summary: "workspace era", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("nightly", "project_1-2026-11-30", { id: "project_1-2026-11-30", projectId: "project_1", dateKey: "2026-11-30", summary: "legacy era", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("maintenance-runs", `maintenance_${key}_weekly_2026-W48`, { schemaVersion: 1, id: `maintenance_${key}_weekly_2026-W48`, workspaceId: "wks_a", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "workspace era", createdAt: FIXED });
    await store.write("maintenance-runs", "maintenance_project_1_weekly_2026-W48", { schemaVersion: 1, id: "maintenance_project_1_weekly_2026-W48", projectId: "project_1", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "legacy era", createdAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    // Both eras appear in the Workspace-scoped read: the conflict preserved the source record and
    // backfilled its `workspaceId`, which is exactly what the snapshot filters on.
    const snapshot = readSnapshot({ stateDir: root, workspaceId: "wks_a" });
    expect(snapshot.nightlyReports.map((report) => report.summary).sort()).toEqual(["legacy era", "workspace era"]);
    expect(snapshot.maintenanceRuns.map((run) => run.summary).sort()).toEqual(["legacy era", "workspace era"]);
  });

  it("merges a conflicting rsi-cycles pair by latest nextScanAt and keeps source history (F2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const key = workspaceStateKey("wks_a");
    await store.write("rsi-cycles", key, { workspaceId: "wks_a", running: false, failures: 1, nextScanAt: FIXED, lastStatus: "failed" });
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0, nextScanAt: "2026-12-05T00:00:00.000Z", lastStatus: "merged", lastMergedAt: "2026-11-30T00:00:00.000Z" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    // The later `nextScanAt` wins, so a cooldown is never shortened by the merge.
    expect(await store.read("rsi-cycles", key)).toMatchObject({ workspaceId: "wks_a", nextScanAt: "2026-12-05T00:00:00.000Z", lastStatus: "merged", lastMergedAt: "2026-11-30T00:00:00.000Z" });
    expect(await store.read("rsi-cycles", "project_1")).toMatchObject({ workspaceId: "wks_a", projectId: "project_1", nextScanAt: "2026-12-05T00:00:00.000Z" });
    expect(report.conflicts).toContainEqual({ collection: "rsi-cycles", from: "project_1", to: key });
  });

  it("preserves both sources when two legacy keys claim one migrated key (F2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    // Both legacy spellings exist for the same owner, so both would re-key onto one target. The
    // second claim must become a conflict rather than overwrite the first.
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0, nextScanAt: "2026-12-05T00:00:00.000Z", lastStatus: "merged" });
    await store.write("rsi-cycles", workspaceStateKey("project_1"), { projectId: "project_1", running: false, failures: 3, nextScanAt: "2026-12-07T00:00:00.000Z", lastStatus: "failed" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.conflicts).toHaveLength(1);
    // Nothing is lost: the target holds one side, the conflicting source is preserved in place.
    const target = await store.read<{ workspaceId?: string; nextScanAt?: string }>("rsi-cycles", workspaceStateKey("wks_a"));
    expect(target).toMatchObject({ workspaceId: "wks_a" });
    const preserved = await store.read<{ workspaceId?: string }>("rsi-cycles", report.conflicts![0].from);
    expect(preserved).toMatchObject({ workspaceId: "wks_a", projectId: "project_1" });
  });

  it("stops rewriting conflicted records on every rerun (R2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const key = workspaceStateKey("wks_a");
    await store.write("rsi-cycles", key, { workspaceId: "wks_a", running: false, failures: 1, nextScanAt: "2026-12-04T00:00:00.000Z", lastStatus: "failed" });
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0, nextScanAt: "2026-12-05T00:00:00.000Z", lastStatus: "merged" });
    await store.write("rsi-schedule", key, { lastWeekly: "2026-W47" });
    await store.write("rsi-schedule", "project_1", { lastWeekly: "2026-W48", lastMonthly: "2026-11" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const first = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const second = await migrateWorkspaceState({ store, paseo, root, now: () => "2026-12-02T00:00:00.000Z" });
    const third = await migrateWorkspaceState({ store, paseo, root, now: () => "2026-12-03T00:00:00.000Z" });

    // Run 1 does the work and takes a backup; a conflict must not make every later boot rewrite the
    // same records and copy the whole state directory again.
    expect(first.backupDir).toBeTruthy();
    expect(Object.keys(first.changed).length).toBeGreaterThan(0);
    for (const rerun of [second, third]) {
      expect(rerun.changed).toEqual({});
      expect(rerun.changedGoals).toBe(0);
      expect(rerun.backupDir).toBe(first.backupDir);
      // The conflict is still reported — it is unresolved state, not a change.
      expect(rerun.conflicts?.length).toBeGreaterThan(0);
    }
  });

  it("takes no backup for a run whose only outcome is an unchanged conflict (R2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const key = workspaceStateKey("wks_a");
    // Target and source already hold exactly what the merge would produce, so the conflict is pure
    // reporting. A conflict alone must never justify copying the whole state directory.
    const settled = { workspaceId: "wks_a", projectId: "project_1", running: false, failures: 0, nextScanAt: "2026-12-05T00:00:00.000Z", lastStatus: "merged" };
    await store.write("rsi-cycles", key, settled);
    await store.write("rsi-cycles", "project_1", settled);
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.conflicts?.length).toBeGreaterThan(0);
    expect(report.changed).toEqual({});
    expect(report.backupDir).toBeNull();
  });

  it("merges against the pending plan's target, not the stale pre-migration record (R3)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const to = workspaceStateKey("wks_a");
    // Both legacy spellings exist. The first-planned spelling (the raw ID) carries the LATER date,
    // so a second claim merging against the stale on-disk target would overwrite it and shorten the
    // cooldown back to the digest spelling's earlier date.
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 2, nextScanAt: "2026-12-20T00:00:00.000Z", lastStatus: "merged", lastStartedAt: FIXED });
    await store.write("rsi-cycles", workspaceStateKey("project_1"), { projectId: "project_1", running: true, failures: 5, nextScanAt: "2026-12-06T00:00:00.000Z", lastStatus: "failed", lastStartedAt: "2026-12-02T00:00:00.000Z", leaseExpiresAt: "2026-12-02T01:00:00.000Z" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    const merged = await store.read<Record<string, unknown>>("rsi-cycles", to);
    // Conservative merge: the cooldown never shortens, and no in-flight lease or failure count is
    // silently dropped by whichever side happened to be planned second.
    expect(merged).toMatchObject({ workspaceId: "wks_a", nextScanAt: "2026-12-20T00:00:00.000Z" });
    expect(merged).toMatchObject({ failures: 5, running: true, lastStartedAt: "2026-12-02T00:00:00.000Z", leaseExpiresAt: "2026-12-02T01:00:00.000Z" });
  });

  it("merges conservatively across every cycle field (R3)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const key = workspaceStateKey("wks_a");
    await store.write("rsi-cycles", key, { workspaceId: "wks_a", running: true, failures: 4, nextScanAt: "2026-12-11T00:00:00.000Z", lastStatus: "failed", leaseExpiresAt: "2026-12-10T00:00:00.000Z", lastMergedAt: "2026-11-20T00:00:00.000Z" });
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 1, nextScanAt: "2026-12-12T00:00:00.000Z", lastStatus: "merged", lastStartedAt: "2026-12-09T00:00:00.000Z", lastMergedAt: "2026-11-29T00:00:00.000Z" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("rsi-cycles", key)).toMatchObject({
      workspaceId: "wks_a",
      nextScanAt: "2026-12-12T00:00:00.000Z",
      failures: 4,
      running: true,
      leaseExpiresAt: "2026-12-10T00:00:00.000Z",
      lastStartedAt: "2026-12-09T00:00:00.000Z",
      lastMergedAt: "2026-11-29T00:00:00.000Z",
    });
  });

  it("keeps the target's later nextScanAt when the source cycle is older (F2)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    const key = workspaceStateKey("wks_a");
    await store.write("rsi-cycles", key, { workspaceId: "wks_a", running: false, failures: 2, nextScanAt: "2026-12-09T00:00:00.000Z", lastStatus: "failed" });
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0, nextScanAt: "2026-12-02T00:00:00.000Z", lastStatus: "merged" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("rsi-cycles", key)).toMatchObject({ nextScanAt: "2026-12-09T00:00:00.000Z", lastStatus: "failed", failures: 2 });
  });

  it("leaves global memory and the host settings overlay untouched", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("memories", "g1", { schemaVersion: 1, id: "g1", scope: "global", projectId: "project_1", rule: "r", reason: "why", projects: ["project_1", "project_2"], createdAt: FIXED, updatedAt: FIXED });
    const overlay = { values: { defaultBranch: "develop" }, nativeSeen: { defaultBranch: "main" } };
    await store.write("host-settings", "host", overlay);
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("memories", "g1")).toMatchObject({ scope: "global", projects: ["project_1", "project_2"] });
    expect(await store.read("memories", "g1")).not.toHaveProperty("workspaceId");
    expect(await store.read("host-settings", "host")).toEqual(overlay);
  });

  it("re-keys workspace-derived filename keys through workspaceStateKey", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0, nextScanAt: FIXED, lastStatus: "merged" });
    await store.write("rsi-schedule", "project_1", { lastWeekly: "2026-W48", lastMonthly: "2026-11" });
    await store.write("nightly", "project_1-2026-11-30", { id: "project_1-2026-11-30", projectId: "project_1", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("nightly-locks", "project_1-2026-11-30", { id: "project_1-2026-11-30", status: "confirmed", completedAt: FIXED });
    await store.write("maintenance-runs", "maintenance_project_1_weekly_2026-W48", { schemaVersion: 1, id: "maintenance_project_1_weekly_2026-W48", projectId: "project_1", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "s", createdAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    const key = workspaceStateKey("wks_a");
    expect(await store.read("rsi-cycles", key)).toMatchObject({ workspaceId: "wks_a", nextScanAt: FIXED, lastStatus: "merged" });
    expect(await store.read("rsi-cycles", "project_1")).toBeNull();
    expect(await store.read("rsi-schedule", key)).toMatchObject({ lastWeekly: "2026-W48", lastMonthly: "2026-11" });
    expect(await store.read("rsi-schedule", "project_1")).toBeNull();
    expect(await store.read("nightly", `${key}-2026-11-30`)).toMatchObject({ id: `${key}-2026-11-30`, workspaceId: "wks_a", dateKey: "2026-11-30" });
    expect(await store.read("nightly", "project_1-2026-11-30")).toBeNull();
    expect(await store.read("nightly-locks", `${key}-2026-11-30`)).toMatchObject({ id: `${key}-2026-11-30`, status: "confirmed" });
    expect(await store.read("maintenance-runs", `maintenance_${key}_weekly_2026-W48`)).toMatchObject({ workspaceId: "wks_a", kind: "weekly" });
    expect(await store.read("maintenance-runs", "maintenance_project_1_weekly_2026-W48")).toBeNull();
  });

  it("re-keys a cycle record that recovery already hashed under its legacy owner", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    // `recoverState` keys `rsi-cycles` with `workspaceStateKey(ownerId)`, and for an unmapped v1
    // Goal that owner is the legacy project ID — so the legacy key is itself already a digest.
    const legacyKey = workspaceStateKey("project_1");
    await store.write("rsi-cycles", legacyKey, { projectId: "project_1", running: false, failures: 0, lastStatus: "merged" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("rsi-cycles", workspaceStateKey("wks_a"))).toMatchObject({ workspaceId: "wks_a", lastStatus: "merged" });
    expect(await store.read("rsi-cycles", legacyKey)).toBeNull();
  });

  it("does not report an already-hashed workspace key as an unmapped legacy project", async () => {
    const { store, root } = await freshStore();
    // A fully migrated directory: the cycle/schedule keys are Workspace digests, not owner IDs.
    const key = workspaceStateKey("wks_a");
    await store.write("rsi-cycles", key, { workspaceId: "wks_a", running: false, failures: 0 });
    await store.write("rsi-schedule", key, { lastWeekly: "2026-W48" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.unmapped).toEqual([]);
    expect(report.mapped).toEqual({});
    expect(await store.read("rsi-schedule", key)).toMatchObject({ lastWeekly: "2026-W48" });
  });

  it("re-keys the longest matching legacy prefix when one owner id prefixes another", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "proj", "/repo/a");
    await legacyProject(store, "proj-two", "/repo/b");
    await store.write("nightly", "proj-two-2026-11-30", { id: "proj-two-2026-11-30", projectId: "proj-two", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    const { paseo } = paseoWith([[
      workspace({ id: "wks_a", workspaceDirectory: "/repo/a", projectRootPath: "/repo/a" }),
      workspace({ id: "wks_b", workspaceDirectory: "/repo/b", projectRootPath: "/repo/b" }),
    ]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    // "proj-" also prefixes "proj-two-…"; the owner must be `proj-two`, not `proj`.
    expect(await store.read("nightly", `${workspaceStateKey("wks_b")}-2026-11-30`)).toMatchObject({ workspaceId: "wks_b", dateKey: "2026-11-30" });
    expect(await store.read("nightly", `${workspaceStateKey("wks_a")}-two-2026-11-30`)).toBeNull();
  });

  it("never steals a re-keyed record from an unmapped owner (F1)", async () => {
    const { store, root } = await freshStore();
    // `proj` maps; `proj-two` does not. "proj-" prefixes every `proj-two-…` key, so a prefix match
    // restricted to the mapped set would hand `proj-two`'s history to `proj`'s Workspace.
    await legacyProject(store, "proj", "/repo/a");
    await legacyProject(store, "proj-two", "/nowhere");
    await store.write("nightly", "proj-two-2026-11-30", { id: "proj-two-2026-11-30", projectId: "proj-two", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("nightly-locks", "proj-two-2026-11-30", { id: "proj-two-2026-11-30", status: "confirmed", completedAt: FIXED });
    await store.write("maintenance-runs", "maintenance_proj-two_weekly_2026-W48", { schemaVersion: 1, id: "maintenance_proj-two_weekly_2026-W48", projectId: "proj-two", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "s", createdAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo/a", projectRootPath: "/repo/a" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped).toEqual({ proj: "wks_a" });
    expect(report.unmapped).toContain("proj-two");
    const stolen = workspaceStateKey("wks_a");
    expect(await store.read("nightly", "proj-two-2026-11-30")).toMatchObject({ projectId: "proj-two" });
    expect(await store.read("nightly-locks", "proj-two-2026-11-30")).toMatchObject({ status: "confirmed" });
    expect(await store.read("maintenance-runs", "maintenance_proj-two_weekly_2026-W48")).toMatchObject({ projectId: "proj-two" });
    expect(await store.read("nightly", `${stolen}-two-2026-11-30`)).toBeNull();
    expect(await store.read("nightly-locks", `${stolen}-two-2026-11-30`)).toBeNull();
    expect(await store.read("maintenance-runs", `maintenance_${stolen}_weekly_2026-W48`)).toBeNull();
    expect(report.rekeyed).toEqual([]);
  });

  it("derives a re-key owner from the record's own projectId before any prefix fallback (F1)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "proj", "/repo/a");
    await legacyProject(store, "proj-two", "/repo/b");
    // The key is shaped for `proj` (longest prefix match), but the record names `proj-two` as its
    // owner. The record field decides the Workspace; the key only supplies the date suffix.
    await store.write("nightly", "proj-2026-11-30", { id: "proj-2026-11-30", projectId: "proj-two", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    const { paseo } = paseoWith([[
      workspace({ id: "wks_a", workspaceDirectory: "/repo/a", projectRootPath: "/repo/a" }),
      workspace({ id: "wks_b", workspaceDirectory: "/repo/b", projectRootPath: "/repo/b" }),
    ]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("nightly", `${workspaceStateKey("wks_b")}-2026-11-30`)).toMatchObject({ workspaceId: "wks_b", projectId: "proj-two", dateKey: "2026-11-30" });
    expect(await store.read("nightly", `${workspaceStateKey("wks_a")}-2026-11-30`)).toBeNull();
    expect(await store.read("nightly", "proj-2026-11-30")).toBeNull();
  });

  it("backfills in place when a record's owner does not match its key shape (F1)", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "proj", "/repo/a");
    // No discovered owner prefixes this key, so there is no suffix to splice. Guessing one would
    // fabricate a dateKey; the record is left on its key with the owner backfilled instead.
    await store.write("nightly", "handwritten_key", { id: "handwritten_key", projectId: "proj", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo/a", projectRootPath: "/repo/a" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("nightly", "handwritten_key")).toMatchObject({ workspaceId: "wks_a", projectId: "proj", id: "handwritten_key" });
  });

  it("never registers a workspaceStateKey digest as a legacy project (R1)", async () => {
    const { store, root } = await freshStore();
    const digest = workspaceStateKey("wks_a");
    // A lock written by the pre-fix NightlyRunner: key `<digest>-<date>`, and NO owner field at
    // all. The key segment is a SHA-256 digest, which is never a legacy project identity.
    await store.write("nightly-locks", `${digest}-2026-11-30`, { id: `${digest}-2026-11-30`, status: "confirmed", completedAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.unmapped).toEqual([]);
    expect(report.unmapped).not.toContain(digest);
    expect(report.rekeyed).toEqual([]);
  });

  it("refuses a phantom digest mapping so a Workspace-era lock is never stolen (R1)", async () => {
    const { store, root } = await freshStore();
    const digestB = workspaceStateKey("wks_b");
    // wks_b's own lock, owner-less, keyed by wks_b's digest. An operator must not be able to map
    // that digest as if it were a legacy project and re-key wks_b's lock under wks_a.
    await store.write("nightly-locks", `${digestB}-2026-11-30`, { id: `${digestB}-2026-11-30`, status: "confirmed", completedAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);
    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const registry = { get: vi.fn(async () => boundConfigFor("wks_a")) };

    expect(report.unmapped).not.toContain(digestB);
    await expect(mapLegacyProject({ store, registry, legacyProjectId: digestB, workspaceId: "wks_a", revision: report.revision, now: () => FIXED }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await store.read("nightly-locks", `${digestB}-2026-11-30`)).toMatchObject({ status: "confirmed" });
    expect(await store.read("nightly-locks", `${workspaceStateKey("wks_a")}-2026-11-30`)).toBeNull();
  });

  it("ignores composite-key records that already carry a workspaceId (R1)", async () => {
    const { store, root } = await freshStore();
    // Already-migrated records: each carries `workspaceId` and retains its legacy `projectId`, and
    // the keys still read as legacy (a crash between the backfill and the re-key leaves exactly
    // this). Discovery must treat them as Workspace-era and not resurrect `old_proj` as an owner
    // needing a mapping — `old_proj` is not in Paseo, so it would be reported unmapped forever.
    await store.write("nightly", "old_proj-2026-11-30", { id: "old_proj-2026-11-30", workspaceId: "wks_a", projectId: "old_proj", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("maintenance-runs", "maintenance_old_proj_weekly_2026-W48", { schemaVersion: 1, id: "maintenance_old_proj_weekly_2026-W48", workspaceId: "wks_a", projectId: "old_proj", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "s", createdAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.unmapped).toEqual([]);
    expect(report.changed).toEqual({});
    expect(report.backupDir).toBeNull();
  });

  it("discovers owners that exist only in nightly, nightly-locks, or maintenance-runs (F4)", async () => {
    const { store, root } = await freshStore();
    // No `projects` record and no goal: these owners exist only as key prefixes plus record fields.
    await store.write("nightly", "ghost_a-2026-11-30", { id: "ghost_a-2026-11-30", projectId: "ghost_a", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("nightly-locks", "ghost_b-2026-11-30", { id: "ghost_b-2026-11-30", status: "confirmed", completedAt: FIXED });
    await store.write("maintenance-runs", "maintenance_ghost_c_weekly_2026-W48", { schemaVersion: 1, id: "maintenance_ghost_c_weekly_2026-W48", projectId: "ghost_c", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "s", createdAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    // Discovered (so they are protected from prefix theft and offerable for manual mapping), and
    // unmapped because they have no `repoPath` to match on.
    expect(report.unmapped).toEqual(expect.arrayContaining(["ghost_a", "ghost_c"]));
    expect(report.mapped).toEqual({});
  });

  it("survives a legacy owner id that is not a safe state key", async () => {
    const { store, root } = await freshStore();
    // `GoalRecordV1.projectId` is a free-form string, so a legacy record can carry an owner that
    // StateStore would reject as a filename. Probing it must not abort the whole migration.
    await store.write("goals", "goal_a", GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_a", projectId: "proj/unsafe:id", status: "merged", rawInput: "x", createdAt: FIXED }));
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_1"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(report.mapped["project_1"]).toBe("wks_a");
    expect(report.unmapped).toContain("proj/unsafe:id");
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBe("wks_a");
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBeUndefined();
  });

  it("does not re-key a migrated key again on a rerun", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "a", "/repo");
    await store.write("nightly", "a-2026-11-30", { id: "a-2026-11-30", projectId: "a", dateKey: "2026-11-30", summary: "s", dream: "d", lessons: [], doneRight: [], promotionGoalIds: [] });
    await store.write("maintenance-runs", "maintenance_a_weekly_2026-W48", { schemaVersion: 1, id: "maintenance_a_weekly_2026-W48", projectId: "a", kind: "weekly", dateKey: "2026-W48", status: "complete", summary: "s", createdAt: FIXED });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    const first = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const second = await migrateWorkspaceState({ store, paseo, root, now: () => "2026-12-02T00:00:00.000Z" });

    expect(first.rekeyed).toHaveLength(2);
    // A short legacy owner id must not prefix-match its own migrated digest key on the rerun.
    expect(second.rekeyed).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(second.backupDir).toBe(first.backupDir);
    expect(await store.read("nightly", `${workspaceStateKey("wks_a")}-2026-11-30`)).toMatchObject({ workspaceId: "wks_a" });
  });

  it("keeps unmapped workspace-derived keys on their legacy filenames", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/elsewhere");
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0 });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo", projectRootPath: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(await store.read("rsi-cycles", "project_1")).toMatchObject({ projectId: "project_1" });
  });

  it("promotes a backfilled goal to schema v2 while keeping the legacy projectId", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);

    await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    const stored = GoalRecordSchema.parse(await store.read("goals", "goal_a"));
    expect(stored.schemaVersion).toBe(2);
    expect(stored.workspaceId).toBe("wks_a");
    expect(stored.projectId).toBe("project_1");
  });

  it("journals the mapping, the ambiguity, and the re-keys", async () => {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/repo");
    await legacyProject(store, "project_2", "/shared");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_2"));
    await store.write("rsi-cycles", "project_1", { projectId: "project_1", running: false, failures: 0 });
    const { paseo } = paseoWith([[
      workspace({ id: "wks_a", workspaceDirectory: "/repo", projectRootPath: "/repo" }),
      workspace({ id: "wks_x", workspaceDirectory: "/shared/x", projectRootPath: "/shared" }),
      workspace({ id: "wks_y", workspaceDirectory: "/shared/y", projectRootPath: "/shared" }),
    ]]);

    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const journal = await store.read<WorkspaceMigrationReport>("meta", "workspace-migration");

    expect(journal).toMatchObject({ mapped: { project_1: "wks_a" }, revision: report.revision });
    expect(journal?.unmapped).toEqual(["project_2"]);
    expect(journal?.candidates["project_2"]).toEqual(["wks_x", "wks_y"]);
    expect(journal?.rekeyed).toContainEqual({ collection: "rsi-cycles", from: "project_1", to: workspaceStateKey("wks_a") });
    expect(journal?.changedGoals).toBe(1);
  });
});

/**
 * The one-owner-per-Workspace rule is enforced in two places — `resolveMapping`'s automatic pass
 * and `mapLegacyProject`'s authorization — and both must derive "already spoken for" from the same
 * union of `manual` and `mapped`. Expressing it twice is how round 2 and round 3 diverged (the
 * automatic pass checked `mapped` alone and auto-assigned a Workspace a manual-only ghost owner
 * still held), so the rule now lives in one exported helper both sites call.
 */
describe("workspaceOwners helper", () => {
  it("maps each owned Workspace back to its single legacy project", () => {
    const owners = workspaceOwners({ manual: { ghost: "wks_a" }, mapped: { project_1: "wks_b" } });
    expect(owners.get("wks_a")).toBe("ghost");
    expect(owners.get("wks_b")).toBe("project_1");
    expect(owners.get("wks_free")).toBeUndefined();
  });

  it("includes a manual-only owner that discovery can no longer see", () => {
    // The ghost dropped out of `mapped` when its last record was deleted, but it still holds
    // `wks_a` and its re-keyed collections still sit under that Workspace's digest.
    expect(workspaceOwners({ manual: { ghost: "wks_a" }, mapped: {} }).get("wks_a")).toBe("ghost");
  });

  it("lets a derived mapping name the owner when both maps agree", () => {
    expect(workspaceOwners({ manual: { project_1: "wks_a" }, mapped: { project_1: "wks_a" } }).get("wks_a")).toBe("project_1");
  });
});

describe("goal ownership during the transition", () => {
  it("prefers a backfilled workspaceId over the legacy projectId", () => {
    // A v1 Goal can carry a backfilled `workspaceId` — from a partially applied migration, or a
    // record written before the v2 promotion. Runtime ownership follows that explicit Workspace.
    const backfilled = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_a", projectId: "project_1", workspaceId: "wks_a", status: "merged", rawInput: "x", createdAt: FIXED });
    expect(goalOwnerId(backfilled)).toBe("wks_a");
  });

  it("keeps legacy projectId resolution inside migration only", () => {
    const legacy = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_b", projectId: "wks_a", status: "merged", rawInput: "x", createdAt: FIXED });
    expect(goalOwnerId(legacy)).toBeUndefined();
    expect(migrationOwnerId(legacy, { wks_a: "wks_a" })).toBe("wks_a");
    expect(migrationOwnerId(legacy, {})).toBeUndefined();
  });
});

describe("mapLegacyProject", () => {
  async function mappableState() {
    const { store, root } = await freshStore();
    await legacyProject(store, "project_1", "/shared");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    const { paseo } = paseoWith([[
      workspace({ id: "wks_x", workspaceDirectory: "/shared/x", projectRootPath: "/shared" }),
      workspace({ id: "wks_y", workspaceDirectory: "/shared/y", projectRootPath: "/shared" }),
    ]]);
    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const registry = { get: vi.fn(async (id: string) => (id === "wks_x" || id === "wks_y" ? boundConfigFor(id) : null)) };
    return { store, root, report, registry };
  }

  it("applies an operator mapping and backfills the same way", async () => {
    const { store, report, registry } = await mappableState();
    expect(report.unmapped).toContain("project_1");

    const mappedReport = await mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_y", revision: report.revision, now: () => FIXED });

    expect(mappedReport.mapped["project_1"]).toBe("wks_y");
    expect(mappedReport.unmapped).not.toContain("project_1");
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBe("wks_y");
  });

  it("maps a legacy owner whose id is not a safe state key", async () => {
    const { store, root } = await freshStore();
    // A free-form legacy `projectId` can never have been a filename, so there is no legacy key to
    // re-key — but probing for one must not throw INVALID_STATE_KEY and abort the mapping.
    await store.write("goals", "goal_a", GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_a", projectId: "proj/unsafe:id", status: "merged", rawInput: "x", createdAt: FIXED }));
    const { paseo } = paseoWith([[workspace({ id: "wks_y", workspaceDirectory: "/shared/wks_y" })]]);
    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const registry = { get: vi.fn(async () => boundConfigFor("wks_y")) };

    const mapped = await mapLegacyProject({ store, registry, legacyProjectId: "proj/unsafe:id", workspaceId: "wks_y", revision: report.revision, now: () => FIXED });

    expect(mapped.mapped["proj/unsafe:id"]).toBe("wks_y");
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBe("wks_y");
  });

  it("rejects a stale journal revision", async () => {
    const { store, registry } = await mappableState();
    await expect(mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_y", revision: "stale", now: () => FIXED }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBeUndefined();
  });

  it("rejects an unknown or unbound workspace", async () => {
    const { store, report, registry } = await mappableState();
    await expect(mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_never_bound", revision: report.revision, now: () => FIXED }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("never auto-assigns a Workspace a manual-only ghost owner still holds (R5)", async () => {
    const { store, root } = await freshStore();
    // `ghost` has no `projects` config, so it can only be mapped by hand.
    await store.write("goals", "goal_ghost", legacyGoal("goal_ghost", "ghost"));
    await store.write("rsi-cycles", "ghost", { projectId: "ghost", running: false, failures: 2, nextScanAt: "2026-12-20T00:00:00.000Z", lastStatus: "merged" });
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);
    const first = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const registry = { get: vi.fn(async () => boundConfigFor("wks_a")) };
    const mapped = await mapLegacyProject({ store, registry, legacyProjectId: "ghost", workspaceId: "wks_a", revision: first.revision, now: () => FIXED });
    expect(mapped.mapped["ghost"]).toBe("wks_a");

    const key = workspaceStateKey("wks_a");
    const ghostCycle = await store.read<Record<string, unknown>>("rsi-cycles", key);
    expect(ghostCycle).toMatchObject({ workspaceId: "wks_a", nextScanAt: "2026-12-20T00:00:00.000Z", failures: 2 });

    // The ghost's last owner-less record disappears, so discovery can no longer see it: it drops
    // out of `mapped` but `journal.manual` still maps it to wks_a, and its re-keyed cycle is there.
    await store.delete("goals", "goal_ghost");
    // A second legacy project now resolves to that very Workspace.
    await legacyProject(store, "project_2", "/repo");
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_2"));
    await store.write("rsi-cycles", "project_2", { projectId: "project_2", running: true, failures: 9, nextScanAt: "2026-12-02T00:00:00.000Z", lastStatus: "failed" });

    const rerun = await migrateWorkspaceState({ store, paseo, root, now: () => "2026-12-04T00:00:00.000Z" });

    expect(rerun.mapped).not.toHaveProperty("ghost");
    expect(rerun.manual).toMatchObject({ ghost: "wks_a" });
    // The automatic pass must not hand wks_a to project_2 behind the ghost's back.
    expect(rerun.mapped).not.toHaveProperty("project_2");
    expect(rerun.unmapped).toContain("project_2");
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBeUndefined();
    // The ghost's re-keyed cycle is neither overwritten nor merged with project_2's.
    expect(await store.read("rsi-cycles", key)).toEqual(ghostCycle);
    expect(await store.read("rsi-cycles", "project_2")).toMatchObject({ projectId: "project_2", nextScanAt: "2026-12-02T00:00:00.000Z", failures: 9 });
    expect(await store.read<{ workspaceId?: string }>("rsi-cycles", "project_2")).not.toHaveProperty("workspaceId");
  });

  it("refuses to map a second legacy project onto an already-owned workspace (F3)", async () => {
    const { store, root } = await freshStore();
    // Two unmapped projects (many-to-one candidates), one Workspace. The operator may claim it for
    // exactly one of them; the second attempt must fail rather than merge two histories.
    await legacyProject(store, "project_1", "/repo");
    await legacyProject(store, "project_2", "/repo");
    await store.write("goals", "goal_a", legacyGoal("goal_a", "project_1"));
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_2"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);
    const report = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const registry = { get: vi.fn(async () => boundConfigFor("wks_a")) };

    const first = await mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_a", revision: report.revision, now: () => FIXED });
    expect(first.mapped["project_1"]).toBe("wks_a");

    await expect(mapLegacyProject({ store, registry, legacyProjectId: "project_2", workspaceId: "wks_a", revision: first.revision, now: () => FIXED }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    // project_2 stays legacy: its goal keeps no owner and it is still listed as unmapped.
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBeUndefined();
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBe("wks_a");
    expect((await store.read<WorkspaceMigrationReport>("meta", "workspace-migration"))?.unmapped).toContain("project_2");
  });

  it("honours the one-owner rule for a manual mapping whose owner is no longer discoverable (R4)", async () => {
    const { store, root } = await freshStore();
    // `ghost` was mapped manually, then its last record was deleted. It drops out of discovery, so
    // it is absent from `journal.mapped` — but `journal.manual` still owns `wks_a`, and its re-keyed
    // collections are still under wks_a's digest. A second project must not claim that Workspace.
    await store.write("goals", "goal_ghost", legacyGoal("goal_ghost", "ghost"));
    await legacyProject(store, "project_2", "/elsewhere");
    await store.write("goals", "goal_b", legacyGoal("goal_b", "project_2"));
    const { paseo } = paseoWith([[workspace({ id: "wks_a", workspaceDirectory: "/repo" })]]);
    const first = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    const registry = { get: vi.fn(async () => boundConfigFor("wks_a")) };
    const mapped = await mapLegacyProject({ store, registry, legacyProjectId: "ghost", workspaceId: "wks_a", revision: first.revision, now: () => FIXED });
    expect(mapped.mapped["ghost"]).toBe("wks_a");

    // The ghost owner's only record disappears, so the next pass cannot rediscover it.
    await store.delete("goals", "goal_ghost");
    const rerun = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });
    expect(rerun.mapped).not.toHaveProperty("ghost");
    expect(rerun.manual).toMatchObject({ ghost: "wks_a" });

    await expect(mapLegacyProject({ store, registry, legacyProjectId: "project_2", workspaceId: "wks_a", revision: rerun.revision, now: () => FIXED }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await store.read<GoalRecord>("goals", "goal_b"))?.workspaceId).toBeUndefined();
  });

  it("refuses to remap a legacy project that is already mapped", async () => {
    const { store, report, registry } = await mappableState();
    const mapped = await mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_y", revision: report.revision, now: () => FIXED });
    await expect(mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_x", revision: mapped.revision, now: () => FIXED }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await store.read<GoalRecord>("goals", "goal_a"))?.workspaceId).toBe("wks_y");
  });

  it("keeps the operator mapping across a later automatic rerun", async () => {
    const { store, root, report, registry } = await mappableState();
    await mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_y", revision: report.revision, now: () => FIXED });
    const { paseo } = paseoWith([[
      workspace({ id: "wks_x", workspaceDirectory: "/shared/x", projectRootPath: "/shared" }),
      workspace({ id: "wks_y", workspaceDirectory: "/shared/y", projectRootPath: "/shared" }),
    ]]);

    const rerun = await migrateWorkspaceState({ store, paseo, root, now: () => FIXED });

    expect(rerun.mapped["project_1"]).toBe("wks_y");
    expect(rerun.unmapped).not.toContain("project_1");
    expect(rerun.changedGoals).toBe(0);
  });

  it("creates its own backup before writing", async () => {
    const { store, report, registry } = await mappableState();
    const mapped = await mapLegacyProject({ store, registry, legacyProjectId: "project_1", workspaceId: "wks_y", revision: report.revision, now: () => "2026-12-03T00:00:00.000Z" });

    expect(mapped.backupDir).toBeTruthy();
    // The backup predates the mapping, so an operator mistake stays reversible.
    const backed = JSON.parse(await readFile(join(mapped.backupDir!, "goals", "goal_a.json"), "utf8"));
    expect(backed.workspaceId).toBeUndefined();
  });
});
