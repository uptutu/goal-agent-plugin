import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../../shared/model";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";
import { MemoryIngestionService } from "./ingestion";

const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "propose", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };

describe("memory ingestion", () => {
  it("creates evidence-backed project memory from a failed run", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-ingestion-"));
    const store = new StateStore(root);
    const memoryStore = new MemoryStore({ projectStore: store });
    await store.write("evidence", "e1", { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "command", label: "tests", status: "failed", required: true, createdAt: "2026-12-01T00:00:00.000Z", summary: "regression failed" });
    const memory = await new MemoryIngestionService({ store, memoryStore, now: () => "2026-12-01T00:00:00.000Z" }).captureRun({ project, goal: { id: "g1", spec: { title: "Fix export" } } as never, runId: "r1" });
    expect(memory).toMatchObject({ scope: "project", status: "candidate", confidence: 0.55 });
    expect(memory?.evidenceRefs).toContain("evidence:e1");
  });
});
