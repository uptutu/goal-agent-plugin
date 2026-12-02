import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GoalRecordSchema } from "../../shared/model";
import { migrateLegacyState } from "./migrations";
import { StateStore } from "./store";

describe("StateStore", () => {
  it("atomically replaces records and serializes concurrent writes", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-state-")));
    await Promise.all([store.write("goals", "one", { value: 1 }), store.write("goals", "one", { value: 2 })]);
    expect(await store.read("goals", "one")).toEqual({ value: 2 });
    expect(await store.list("goals")).toHaveLength(1);
  });
  it("preserves corrupt records and fails loudly", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-state-"));
    await mkdir(join(root, "goals"));
    await writeFile(join(root, "goals", "bad.json"), "{broken");
    await expect(new StateStore(root).list("goals")).rejects.toMatchObject({ code: "STATE_CORRUPT" });
    expect(await readFile(join(root, "goals", "bad.json"), "utf8")).toBe("{broken");
  });
  it("rejects traversal keys", async () => {
    await expect(new StateStore("/tmp/state").read("goals", "../secrets")).rejects.toMatchObject({ code: "INVALID_STATE_KEY" });
  });
});

it("migrates legacy records without deleting source files", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-migrate-"));
  await mkdir(join(root, "goals"));
  await mkdir(join(root, "proposals"));
  await writeFile(join(root, "goals", "old.json"), JSON.stringify({ id: "old_1", status: "pending-approval", goalText: "Old goal" }));
  const report = await migrateLegacyState(root);
  expect(report).toMatchObject({ goals: 1, proposals: 0 });
  expect(await readFile(join(root, "goals", "old.json"), "utf8")).toContain("Old goal");
});

it("migrated legacy goals stay schema v1 readable through GoalRecordSchema", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-migrate-"));
  await mkdir(join(root, "goals"));
  await writeFile(join(root, "goals", "old.json"), JSON.stringify({ id: "old_1", status: "pending-approval", goalText: "Old goal" }));
  await migrateLegacyState(root);
  const record = GoalRecordSchema.parse(await new StateStore(root).read("goals", "old_1"));
  expect(record.schemaVersion).toBe(1);
  expect(record.projectId).toBe("legacy_old_1");
  expect(record.workspaceId).toBeUndefined();
});

it("gives each ownerless legacy goal its own synthetic migration owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-migrate-"));
  await mkdir(join(root, "goals"));
  await writeFile(join(root, "goals", "one-source.json"), JSON.stringify({ id: "one", status: "draft", goalText: "One" }));
  await writeFile(join(root, "goals", "two-source.json"), JSON.stringify({ id: "two", status: "draft", goalText: "Two" }));
  await migrateLegacyState(root);
  const store = new StateStore(root);
  const one = await store.read<Record<string, unknown>>("goals", "one");
  const two = await store.read<Record<string, unknown>>("goals", "two");
  expect(one).toMatchObject({ projectId: "legacy_one" });
  expect(two).toMatchObject({ projectId: "legacy_two" });
  expect(one).not.toHaveProperty("workspaceId");
  expect(two).not.toHaveProperty("workspaceId");
});
