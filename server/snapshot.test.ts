import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSnapshot } from "./snapshot";

describe("extended snapshot", () => {
  it("keeps not_run evidence and metrics without inventing cost", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-"));
    await mkdir(join(root, "evidence"));
    await writeFile(join(root, "evidence", "e1.json"), JSON.stringify({ schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "review", label: "browser", status: "not_run", required: true, reason: "No browser", createdAt: "2026-12-01T00:00:00.000Z", summary: "browser" }));
    const snapshot = readSnapshot({ stateDir: root });
    expect(snapshot.evidence[0]).toMatchObject({ status: "not_run", reason: "No browser" });
    expect(snapshot.metrics.notRunChecks).toBe(1);
    expect(snapshot.metrics.costUsd).toBeUndefined();
  });
  it("shows persisted RSI cooldown", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-"));
    await mkdir(join(root, "rsi"));
    await writeFile(join(root, "rsi", "p1.json"), JSON.stringify({ projectId: "p1", lastMergedAt: "2026-12-01T00:00:00.000Z", nextScanAt: "2026-12-01T01:00:00.000Z" }));
    expect(readSnapshot({ stateDir: root }).rsiState.nextScanAt).toBe("2026-12-01T01:00:00.000Z");
  });
  it("exposes goal contract, clarification, run plan, and audit events", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-"));
    await mkdir(join(root, "goals"));
    await mkdir(join(root, "runs"));
    await mkdir(join(root, "events"));
    await writeFile(join(root, "goals", "g1.json"), JSON.stringify({
      id: "g1", status: "clarifying", rawInput: "Add filters", restatement: "Add status filters", assumptions: ["Reuse query state"],
      clarificationMessages: [{ id: "m1", role: "user", text: "Add filters", at: "2026-12-01T00:00:00.000Z", specRevision: 0 }],
      spec: { title: "Filters", problem: "Hard to find goals", desiredOutcome: "Filter by status", acceptanceCriteria: [] },
    }));
    await writeFile(join(root, "runs", "r1.json"), JSON.stringify({
      id: "r1", goalId: "g1", attempt: 1, status: "running", currentStep: "implement", startedAt: "2026-12-01T00:00:00.000Z",
      plan: [{ id: "s1", title: "Implement", outcome: "Filters work", dependsOn: [], acceptanceIds: [], stopCondition: "Tests fail" }],
    }));
    await writeFile(join(root, "events", "e1.json"), JSON.stringify({
      id: "e1", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "goal.create", goalId: "g1", result: "ok", details: {},
    }));
    const snapshot = readSnapshot({ stateDir: root });
    expect(snapshot.goals[0]).toMatchObject({ rawInput: "Add filters", restatement: "Add status filters", riskLevel: "low" });
    expect(snapshot.goals[0].clarificationMessages[0]).toMatchObject({ role: "user", text: "Add filters" });
    expect(snapshot.executions[0].plan[0]).toMatchObject({ title: "Implement" });
    expect(snapshot.events[0]).toMatchObject({ action: "goal.create", goalId: "g1" });
  });
});
