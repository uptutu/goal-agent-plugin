import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { MemoryIngestionService } from "./ingestion";
import { decideMemory } from "./decision";

const SCOPE_A = projectScope("proj_a");

const now = "2026-12-01T00:00:00.000Z";
const workspace: ProjectConfig = ProjectConfigSchema.parse({
  schemaVersion: 3, scope: SCOPE_A, projectId: "paseo_1", repoPath: "/repo",
  baseBranch: "main", boundAt: now, lastSeenAt: now, timezone: "UTC",
});
const headSha = "a".repeat(40);

function goal(status: string) {
  return GoalRecordSchema.parse({
    schemaVersion: 2, id: "g1", workspaceId: SCOPE_A, rawInput: "Fix export", status, createdAt: now,
    ...(status === "merged" ? { mergedSha: "b".repeat(40) } : {}),
  });
}

async function writeRun(store: StateStore) {
  const run = WorkflowRunSchema.parse({
    schemaVersion: 1, id: "r1", goalId: "g1", ownerWorkspaceId: SCOPE_A, attempt: 1,
    status: "verifying", headSha, startedAt: now, currentStep: "verify", verificationEvidenceIds: ["e1"],
  });
  await store.write("runs", run.id, run);
}

describe("memory ingestion", () => {
  it("creates evidence-backed project memory from a failed run", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-ingestion-"));
    const store = new StateStore(root);
    const memoryStore = new MemoryStore({ projectStore: store });
    await writeRun(store);
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "command", label: "tests", status: "failed", required: true, observedSha: headSha, createdAt: now, summary: "regression failed" });
    const memory = await new MemoryIngestionService({ store, memoryStore, now: () => now }).captureRun({ workspace, goal: goal("failed"), runId: "r1" });
    expect(memory).toMatchObject({ scope: "project", workspaceId: SCOPE_A, status: "candidate", confidence: 0.55 });
    expect(memory?.projectId).toBeUndefined();
    expect(memory?.projects).toEqual([SCOPE_A]);
    expect(memory?.evidenceRefs).toContain("evidence:e1");
  });

  it("learns from a merged, reviewed run once and ignores an unmerged or stale observation", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "memory-ingestion-")));
    const memoryStore = new MemoryStore({ projectStore: store });
    const ingestion = new MemoryIngestionService({ store, memoryStore, now: () => now });
    await writeRun(store);
    const review = { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "review", label: "review", status: "passed", required: true, createdAt: now, summary: "looks good" };
    await store.write("evidence", review.id, { ...review, observedSha: "c".repeat(40) });
    await expect(ingestion.captureRun({ workspace, goal: goal("merged"), runId: "r1" })).resolves.toBeNull();
    await store.write("evidence", review.id, { ...review, observedSha: headSha });
    await expect(ingestion.captureRun({ workspace, goal: goal("pr-open"), runId: "r1" })).resolves.toBeNull();
    const learned = await ingestion.captureRun({ workspace, goal: goal("merged"), runId: "r1" });
    expect(learned?.confidence).toBe(0.7);
    expect(await ingestion.captureRun({ workspace, goal: goal("merged"), runId: "r1" })).toEqual(learned);
    expect(await memoryStore.listProject(SCOPE_A)).toHaveLength(1);
  });

  it("captures user corrections as Workspace-owned memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-ingestion-"));
    const store = new StateStore(root);
    const memoryStore = new MemoryStore({ projectStore: store });
    const memory = await new MemoryIngestionService({ store, memoryStore, now: () => now }).captureCorrection({ workspace, text: "Always run typecheck" });
    expect(memory.workspaceId).toBe(SCOPE_A);
    expect(memory.projectId).toBeUndefined();
    expect(memory.projects).toEqual([SCOPE_A]);
    expect(memory.seenDates).toEqual(["2026-12-01"]);
  });

  it("rejects an unrelated goal or empty correction before capturing provenance", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "memory-ingestion-")));
    const memoryStore = new MemoryStore({ projectStore: store });
    const ingestion = new MemoryIngestionService({ store, memoryStore });
    await store.write("goals", "other", { ...goal("approved"), id: "other", workspaceId: projectScope("proj_b") });
    await expect(ingestion.captureCorrection({ workspace, goalId: "other", text: "use tests" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ingestion.captureCorrection({ workspace, text: " " })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await memoryStore.listProject(SCOPE_A)).toEqual([]);
  });

  it.each(["activate", "deprecate"] as const)("preserves a concurrent %s decision during correction capture", async decision => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "memory-ingestion-")));
    const memoryStore = new MemoryStore({ projectStore: store });
    const ingestion = new MemoryIngestionService({ store, memoryStore, now: () => now });
    const candidate = await ingestion.captureCorrection({ workspace, text: "Run typecheck" });
    if (decision === "deprecate") await memoryStore.write({ ...candidate, status: "active" });
    const compareAndSwap = store.compareAndSwap.bind(store);
    let intercepted = false;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (...args) => {
      if (!intercepted && args[0] === "memories") {
        intercepted = true;
        await decideMemory({
          store, workspaceId: SCOPE_A, memoryId: candidate.id, expectedVersion: 1,
          decision, reason: "Reviewed", assertCanActivate: async () => {},
        });
      }
      return compareAndSwap(...args);
    });
    await ingestion.captureCorrection({ workspace, text: "Run typecheck" });
    expect(await memoryStore.read(candidate.id, "project")).toMatchObject({
      version: 2, status: decision === "activate" ? "active" : "deprecated",
    });
  });

  it("deduplicates concurrent corrections", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "memory-ingestion-")));
    const memoryStore = new MemoryStore({ projectStore: store });
    const ingestion = new MemoryIngestionService({ store, memoryStore });
    const captured = await Promise.all([
      ingestion.captureCorrection({ workspace, text: "Use regression tests" }),
      ingestion.captureCorrection({ workspace, text: "Use regression tests" }),
    ]);
    expect(captured[0].id).toBe(captured[1].id);
    expect(await memoryStore.listProject(SCOPE_A)).toHaveLength(1);
  });
});
