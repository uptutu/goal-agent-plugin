import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type GoalRecord, type LessonRecord, type StoredEvent } from "../../shared/model";
import { ProjectConfigSchema, projectScope, type ProjectConfig } from "../../shared/project";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { localDateKey, mergeLesson, NightlyRunner, shouldPromote, type NightlyGenerator, type NightlyReport } from "./nightly";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");
const SCOPE_OPS = projectScope("proj_ops");
const SCOPE_OPS_NIGHTLY = projectScope("proj_ops/nightly build");

let store: StateStore;
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "learning-"))); });

const now = "2026-12-01T00:00:00.000Z";
function workspaceConfig(workspaceId: string): ProjectConfig {
  return ProjectConfigSchema.parse({
    schemaVersion: 3, scope: workspaceId, projectId: `paseo_${workspaceId}`, repoPath: "/repo", kind: "git",
    baseBranch: "main", boundAt: now, lastSeenAt: now, timezone: "UTC", conflictReason: null,
  });
}

function event(id: string, at: string, details: Record<string, unknown>, goalId?: string): StoredEvent {
  return { schemaVersion: 1, id, at, actor: "goal-agent", action: `action.${id}`, result: "ok", goalId, details };
}

function generator(captured?: Array<{ workspaceId: string; events: StoredEvent[] }>): NightlyGenerator {
  return async ({ workspace, dateKey, events }) => {
    captured?.push({ workspaceId: workspace.scope, events });
    return {
      summary: `${workspace.scope} ${dateKey}: ${events.length} events`,
      dream: "dream",
      candidates: [{ rule: "Run tests before claiming done", reason: "Missing verification", evidenceRefs: [`workspace:${workspace.scope}`] }],
      doneRight: events.map((item) => item.action),
    };
  };
}

describe("nightly learning", () => {
  const candidate = { rule: "Run tests before claiming done", reason: "Missing verification", evidenceRefs: ["commit:abc"] };
  it("counts distinct dates only", () => {
    let lesson = mergeLesson(null, candidate, "2026-12-01");
    lesson = mergeLesson(lesson, candidate, "2026-12-01");
    lesson = mergeLesson(lesson, candidate, "2026-12-02");
    expect(lesson.seenDates).toEqual(["2026-12-01", "2026-12-02"]);
    expect(shouldPromote(lesson)).toBe(false);
    expect(shouldPromote(mergeLesson(lesson, candidate, "2026-12-03"))).toBe(true);
  });
  it("uses IANA timezones across DST", () => {
    expect(localDateKey("2026-12-01T18:00:00.000Z", "Asia/Shanghai")).toBe("2026-12-02");
    expect(localDateKey("2026-03-08T06:30:00.000Z", "America/New_York")).toBe("2026-03-08");
  });
  it("shares one generation across concurrent nightly runs", async () => {
    const generate = vi.fn().mockResolvedValue({ summary: "quiet", dream: "rest", candidates: [], doneRight: [] });
    const runner = new NightlyRunner(store, generate);
    const workspace = workspaceConfig(SCOPE_A);
    const [first, second] = await Promise.all([runner.run(workspace, "2026-12-01"), runner.run(workspace, "2026-12-01")]);
    expect(second).toEqual(first);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("is idempotent for a local date", async () => {
    const runner = new NightlyRunner(store, async () => ({ summary: "quiet", dream: "rest", candidates: [], doneRight: ["tests"] }));
    const workspace = workspaceConfig(SCOPE_A);
    const first = await runner.run(workspace, "2026-12-01");
    expect(await runner.run(workspace, "2026-12-01")).toEqual(first);
    expect(await store.list("nightly")).toHaveLength(1);
  });
});

describe("nightly workspace scoping", () => {
  it("keeps nightly reports and lessons workspace-scoped", async () => {
    const runner = new NightlyRunner(store, generator());
    const workspaceA = workspaceConfig(SCOPE_A);
    const workspaceB = workspaceConfig(SCOPE_B);
    await runner.run(workspaceA, "2026-12-01");
    await runner.run(workspaceB, "2026-12-01");
    const reports = await store.list<NightlyReport>("nightly");
    expect(reports.map((item) => item.workspaceId).sort()).toEqual([SCOPE_A, SCOPE_B]);
    // Both Workspaces generated the same rule; each keeps its own lesson (no cross-Workspace merge).
    const lessons = await store.list<LessonRecord>("lessons");
    expect(lessons.map((lesson) => lesson.workspaceId).sort()).toEqual([SCOPE_A, SCOPE_B]);
    const reportA = reports.find((report) => report.workspaceId === SCOPE_A)!;
    expect(reportA.lessons.every((lesson) => lesson.workspaceId === SCOPE_A)).toBe(true);
  });

  it("reads only the Workspace's own events", async () => {
    const goalA = GoalRecordSchema.parse({ schemaVersion: 2, id: "g_a", workspaceId: SCOPE_A, status: "merged", rawInput: "Alpha", createdAt: now });
    await store.write("goals", goalA.id, goalA);
    await store.appendEvent(event("e_a", "2026-12-01T10:00:00.000Z", { workspaceId: SCOPE_A }));
    await store.appendEvent(event("e_b", "2026-12-01T11:00:00.000Z", { workspaceId: SCOPE_B }));
    await store.appendEvent(event("e_goal_a", "2026-12-01T12:00:00.000Z", {}, "g_a"));
    await store.appendEvent(event("e_other_day", "2026-11-30T10:00:00.000Z", { workspaceId: SCOPE_A }));
    const captured: Array<{ workspaceId: string; events: StoredEvent[] }> = [];
    const runner = new NightlyRunner(store, generator(captured));
    await runner.run(workspaceConfig(SCOPE_A), "2026-12-01");
    expect(captured).toHaveLength(1);
    expect(captured[0].workspaceId).toBe(SCOPE_A);
    expect(captured[0].events.map((item) => item.id).sort()).toEqual(["e_a", "e_goal_a"]);
  });

  it("ignores pre-schema events without details instead of crashing", async () => {
    await store.write("events", "e_pre_schema", {
      schemaVersion: 1, id: "e_pre_schema", at: "2026-12-01T10:00:00.000Z", actor: "system", action: "legacy.event", result: "ok",
    } as unknown as StoredEvent);
    const captured: Array<{ workspaceId: string; events: StoredEvent[] }> = [];
    await expect(new NightlyRunner(store, generator(captured)).run(workspaceConfig(SCOPE_A), "2026-12-01")).resolves.toMatchObject({ workspaceId: SCOPE_A });
    expect(captured[0].events).toEqual([]);
  });

  it("ignores ownerless legacy events and lessons with colliding project ids", async () => {
    const legacyGoal = GoalRecordSchema.parse({ schemaVersion: 1, id: "g_legacy", projectId: SCOPE_A, status: "merged", rawInput: "Legacy", createdAt: now });
    await store.write("goals", legacyGoal.id, legacyGoal);
    await store.write("lessons", "lesson_legacy", {
      schemaVersion: 1, id: "lesson_legacy", projectId: SCOPE_A, rule: "Run tests before claiming done", reason: "legacy",
      evidenceRefs: [], fixRefs: [], doneRight: [], seenDates: ["2026-11-29", "2026-11-30", "2026-12-01"], status: "candidate",
    });
    await store.appendEvent(event("e_legacy_direct", "2026-12-01T10:00:00.000Z", { projectId: SCOPE_A }));
    await store.appendEvent(event("e_legacy_goal", "2026-12-01T11:00:00.000Z", {}, legacyGoal.id));
    const captured: Array<{ workspaceId: string; events: StoredEvent[] }> = [];
    await new NightlyRunner(store, generator(captured)).run(workspaceConfig(SCOPE_A), "2026-12-01");
    expect(captured[0].events).toEqual([]);
    const legacyLesson = await store.read<Record<string, unknown>>("lessons", "lesson_legacy");
    expect(legacyLesson).toMatchObject({ status: "candidate" });
    expect(legacyLesson).not.toHaveProperty("workspaceId");
    expect(await store.read("goals", "lesson_promotion_lesson_legacy")).toBeNull();
  });

  it("creates Workspace-owned promotion goals only for its own lessons", async () => {
    await store.write("lessons", "lesson_a", {
      schemaVersion: 1, id: "lesson_a", workspaceId: SCOPE_A, rule: "Check export shape", reason: "r",
      evidenceRefs: [], fixRefs: [], doneRight: [], seenDates: ["2026-11-29", "2026-11-30", "2026-12-01"], status: "candidate",
    });
    const runner = new NightlyRunner(store, generator());
    await runner.run(workspaceConfig(SCOPE_A), "2026-12-01");
    await runner.run(workspaceConfig(SCOPE_B), "2026-12-01");
    const goals = await store.list<GoalRecord>("goals");
    expect(goals).toHaveLength(1);
    expect(goals[0]).toMatchObject({ schemaVersion: 2, workspaceId: SCOPE_A, kind: "maintenance" });
    const promoted = await store.read<LessonRecord>("lessons", "lesson_a");
    expect(promoted?.status).toBe("promoted");
  });

  /**
   * The promotion Goal is written straight into the `goals` collection, so it must be a complete
   * `GoalRecord` — every other reader (`GoalService.get/list`, the Scheduler, the migration) parses
   * that collection through `GoalRecordSchema` and a hand-built literal missing the schema's
   * defaults would throw on the next read.
   */
  it("writes promotion goals as fully parsed GoalRecords", async () => {
    await store.write("lessons", "lesson_a", {
      schemaVersion: 1, id: "lesson_a", workspaceId: SCOPE_A, rule: "Check export shape", reason: "r",
      evidenceRefs: [], fixRefs: [], doneRight: [], seenDates: ["2026-11-29", "2026-11-30", "2026-12-01"], status: "candidate",
    });
    await new NightlyRunner(store, generator()).run(workspaceConfig(SCOPE_A), "2026-12-01");
    const stored = await store.read<Record<string, unknown>>("goals", "goal_lesson_promotion_lesson_a")
      ?? await store.read<Record<string, unknown>>("goals", "lesson_promotion_lesson_a");
    expect(stored).not.toBeNull();
    // The schema defaults the record literal never supplied; a raw literal has none of these.
    expect(stored).toMatchObject({ revision: 0, humanStopped: false, clarificationPhase: "idle" });
    expect(stored).toMatchObject({ clarificationAnswers: [], clarificationQuestions: [], clarificationMessages: [], questionnaireAnswers: [], assumptions: [] });
    // And it must round-trip through the schema every other reader uses.
    expect(() => GoalRecordSchema.parse(stored)).not.toThrow();
    expect(stored).not.toHaveProperty("projectId");
  });

  it("records the Workspace owner on its lock so migration cannot mistake the key for a project", async () => {
    const runner = new NightlyRunner(store, generator());
    const workspace = workspaceConfig(SCOPE_A);
    await runner.run(workspace, "2026-12-01");
    // The lock key is `<digest>-<date>` and the digest is not an owner identity. Without an explicit
    // `workspaceId`, migration's key-prefix fallback reads the digest as a legacy project.
    const lock = await store.read<{ id: string; workspaceId?: string; status: string }>("nightly-locks", `${workspaceStateKey(SCOPE_A)}-2026-12-01`);
    expect(lock).toMatchObject({ workspaceId: SCOPE_A, status: "confirmed" });
  });

  it("marks the in-flight lock with its Workspace owner too", async () => {
    let observed: { workspaceId?: string; status: string } | null = null;
    const runner = new NightlyRunner(store, async ({ workspace }) => {
      observed = await store.read<{ workspaceId?: string; status: string }>("nightly-locks", `${workspaceStateKey(workspace.scope)}-2026-12-01`);
      return { summary: "s", dream: "d", candidates: [], doneRight: [] };
    });
    await runner.run(workspaceConfig(SCOPE_A), "2026-12-01");
    expect(observed).toMatchObject({ workspaceId: SCOPE_A, status: "running" });
  });

  it("uses hashed filename keys for path-like Workspace IDs", async () => {
    const runner = new NightlyRunner(store, generator());
    const workspace = workspaceConfig(SCOPE_OPS_NIGHTLY);
    const report = await runner.run(workspace, "2026-12-01");
    expect(report.workspaceId).toBe(SCOPE_OPS_NIGHTLY);
    expect(report.id).toBe(`${workspaceStateKey(SCOPE_OPS_NIGHTLY)}-2026-12-01`);
    expect(report.id).not.toContain(SCOPE_OPS);
  });
});
