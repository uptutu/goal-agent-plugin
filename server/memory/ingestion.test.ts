import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { MemoryIngestionService } from "./ingestion";

const SCOPE_A = projectScope("proj_a");

const now = "2026-12-01T00:00:00.000Z";
const workspace: ProjectConfig = ProjectConfigSchema.parse({
  schemaVersion: 3, scope: SCOPE_A, projectId: "paseo_1", repoPath: "/repo",
  baseBranch: "main", boundAt: now, lastSeenAt: now, timezone: "UTC",
});

describe("memory ingestion", () => {
  it("creates evidence-backed project memory from a failed run", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-ingestion-"));
    const store = new StateStore(root);
    const memoryStore = new MemoryStore({ projectStore: store });
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "command", label: "tests", status: "failed", required: true, createdAt: "2026-12-01T00:00:00.000Z", summary: "regression failed" });
    const memory = await new MemoryIngestionService({ store, memoryStore, now: () => "2026-12-01T00:00:00.000Z" }).captureRun({ workspace, goal: { id: "g1", spec: { title: "Fix export" } } as never, runId: "r1" });
    expect(memory).toMatchObject({ scope: "project", workspaceId: SCOPE_A, status: "candidate", confidence: 0.55 });
    expect(memory?.projectId).toBeUndefined();
    expect(memory?.projects).toEqual([SCOPE_A]);
    expect(memory?.evidenceRefs).toContain("evidence:e1");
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
});
