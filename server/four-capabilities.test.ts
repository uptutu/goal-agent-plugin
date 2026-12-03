import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema, type EvidenceRecord } from "../shared/model";
import { DeliveryReportSchema } from "../shared/delivery-rpc";
import { ProjectConfigSchema } from "../shared/project";
import { buildDeliveryReport } from "./delivery/report";
import { decideMemory } from "./memory/decision";
import { MemoryIngestionService } from "./memory/ingestion";
import { retrieveMemories, searchKnowledge } from "./memory/retrieval";
import { MemoryStore } from "./memory/store";
import { memoryTaskSignals } from "./memory/task";
import { MemoryUsageService } from "./memory/usage";
import { StateStore } from "./state/store";

describe("four capabilities feedback chain", () => {
  it("activates a correction, uses its version, and reports HEAD-bound results across restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "four-capabilities-"));
    const store = new StateStore(root);
    const memoryStore = new MemoryStore({ projectStore: store });
    const scope = "project:v1:alpha";
    const now = "2026-12-03T01:00:00.000Z";
    const workspace = ProjectConfigSchema.parse({
      schemaVersion: 3, scope, projectId: "alpha", repoPath: "/repo",
      baseBranch: "main", boundAt: now, lastSeenAt: now,
    });
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2, id: "goal1", workspaceId: scope, status: "approved",
      rawInput: "Fix timeout regression", createdAt: now,
      specRevision: 1, specHash: "confirmed-spec",
      acceptance: [
        { id: "test", kind: "objective_gate", description: "Timeout regression passes" },
        { id: "review", kind: "independent_review", description: "Independent review passes" },
      ],
    });
    await store.write("goals", goal.id, goal);
    const candidate = await new MemoryIngestionService({ store, memoryStore }).captureCorrection({
      workspace, goalId: goal.id, text: "Add a timeout regression test before changing async behavior",
    });
    const searchInput = { store: memoryStore, workspaceId: scope, globalMemoryMode: "off" as const, ...memoryTaskSignals(goal) };
    expect((await searchKnowledge(searchInput)).selected).toEqual([]);
    const decision = await decideMemory({
      store, workspaceId: scope, memoryId: candidate.id, expectedVersion: candidate.version,
      decision: "activate", reason: "Reviewed against the regression", assertCanActivate: async () => {},
    });
    const knowledge = await searchKnowledge(searchInput);
    expect(knowledge.selected).toEqual([expect.objectContaining({ memoryId: candidate.id, version: decision.toVersion })]);
    expect((await memoryStore.read(candidate.id, "project"))?.usageCount).toBe(0);
    const run = WorkflowRunSchema.parse({
      schemaVersion: 1, id: "run1", goalId: goal.id, ownerWorkspaceId: scope,
      specHash: goal.specHash,
      attempt: 1, status: "verifying", startedAt: now, headSha: "a".repeat(40),
      verificationEvidenceIds: ["test1", "review1"],
    });
    const usage = new MemoryUsageService({ store, memoryStore });
    await usage.recordSelection({ workspaceId: scope, goal, run, memories: await retrieveMemories(searchInput) });
    await store.write("runs", run.id, run);
    for (const [id, criterionId, kind] of [["test1", "test", "command"], ["review1", "review", "review"]] as const) {
      const evidence: EvidenceRecord = {
        schemaVersion: 1, id, goalId: goal.id, runId: run.id, criterionId, kind,
        label: id, status: "passed", observedSha: run.headSha, required: true, createdAt: now, summary: "Passed",
      };
      await store.write("evidence", id, evidence);
    }
    const restartedStore = new StateStore(root);
    const restartedMemory = new MemoryStore({ projectStore: restartedStore });
    const restartedUsage = new MemoryUsageService({ store: restartedStore, memoryStore: restartedMemory });
    await restartedUsage.recordSelection({ workspaceId: scope, goal, run, memories: await retrieveMemories(searchInput) });
    expect((await restartedMemory.read(candidate.id, "project"))?.usageCount).toBe(1);
    const evaluation = await restartedUsage.evaluateRun({ workspaceId: scope, goal, runId: run.id });
    expect(evaluation.outcome).toBe("passed");
    expect(run.memoryTrace?.entries).toEqual([{ memoryId: candidate.id, scope: "project", version: decision.toVersion }]);
    expect(JSON.stringify(run.memoryTrace)).not.toContain(candidate.rule);
    const report = DeliveryReportSchema.parse(await buildDeliveryReport(restartedStore, scope, goal.id));
    expect(report.acceptance.map(criterion => criterion.status)).toEqual(["passed", "passed"]);
    expect(report.review.status).toBe("passed");
    expect(report.memory).toMatchObject({
      status: "passed", attribution: "co-occurrence",
      entries: [{
        memoryId: candidate.id, memoryScope: "project", memoryVersion: decision.toVersion,
        selected: true, outcome: "passed", outcomeHeadSha: run.headSha,
        outcomeEvidenceIds: ["test1", "review1"],
      }],
    });
    expect(report.deployment.status).toBe("not_run");
    expect(report.operation.status).toBe("not_run");
    await restartedStore.write("runs", run.id, { ...run, headSha: "b".repeat(40) });
    expect((await restartedUsage.evaluateRun({ workspaceId: scope, goal, runId: run.id })).outcome).toBe("not_run");
    expect((await buildDeliveryReport(restartedStore, scope, goal.id)).acceptance.every(criterion => criterion.status === "not_run")).toBe(true);
    await expect(buildDeliveryReport(restartedStore, "project:v1:other", goal.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
