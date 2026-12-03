import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { GoalRecordSchema, type GoalRecord } from "../../shared/model";
import { StateStore } from "../state/store";
import { GoalService } from "../goals/service";
import { requireWorkspaceRecord } from "./ownership";

let store: StateStore;
let goals: GoalService;
const clock = () => "2026-12-01T00:00:00.000Z";

beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "goal-ownership-")));
  goals = new GoalService({ store, clock });
});

describe("requireWorkspaceRecord", () => {
  it("rejects a goal action from another workspace", async () => {
    const goalB = await goals.create({ workspaceId: "wks_b", rawInput: "Beta goal" });
    await expect(requireWorkspaceRecord(store, "goals", goalB.id, "wks_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects a missing record as NOT_FOUND without leaking existence", async () => {
    await expect(requireWorkspaceRecord(store, "goals", "goal_missing", "wks_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("returns the record owned by the workspace", async () => {
    const goalA = await goals.create({ workspaceId: "wks_a", rawInput: "Alpha goal" });
    const record = await requireWorkspaceRecord<GoalRecord>(store, "goals", goalA.id, "wks_a");
    expect(record.id).toBe(goalA.id);
    expect(record.workspaceId).toBe("wks_a");
  });

  it("hides legacy records that have no Workspace owner", async () => {
    const legacy = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_v1", projectId: "project_1", status: "draft", rawInput: "Legacy", createdAt: clock() });
    await store.write("goals", legacy.id, legacy);
    await expect(requireWorkspaceRecord(store, "goals", legacy.id, "wks_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("accepts a backfilled legacy record owned by the workspace", async () => {
    const backfilled = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_v1", projectId: "project_1", workspaceId: "wks_a", status: "draft", rawInput: "Legacy", createdAt: clock() });
    await store.write("goals", backfilled.id, backfilled);
    const record = await requireWorkspaceRecord<GoalRecord>(store, "goals", backfilled.id, "wks_a");
    expect(record.id).toBe("goal_v1");
  });

  it("hides organized goals from normal RPCs while allowing organization actions", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await goals.create({ workspaceId: "wks_a", rawInput: "Archived goal" })),
      status: "failed",
      archivedAt: clock(),
    });
    await store.write("goals", goal.id, goal);
    await expect(requireWorkspaceRecord(store, "goals", goal.id, "wks_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await requireWorkspaceRecord<GoalRecord>(store, "goals", goal.id, "wks_a", { includeHidden: true })).toMatchObject({ archivedAt: clock() });
  });
});
