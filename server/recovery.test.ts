import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StateStore } from "./state/store";
import { recoverState } from "./recovery";
import type { Effect } from "../shared/model";

function effect(status: Effect["status"], kind: Effect["kind"]): Effect {
  return { schemaVersion: 1, id: "effect_1", goalId: "goal_1", kind, status, branch: "goal/goal_1", prNumber: 42 };
}

describe("recovery", () => {
  it("confirms a push that succeeded before a crash", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    const git = { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
    const github = { inspectPr: vi.fn() };
    const report = await recoverState({ store, git: git as never, github: github as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", sha: "a".repeat(40) });
  });
  it("blocks the goal when an effect cannot be reconciled", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    const report = await recoverState({ store, git: { remoteHead: vi.fn().mockRejectedValue(new Error("offline")) } as never, github: {} as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.blockedGoals).toContain("goal_1");
  });
  it("finalizes a merge confirmed remotely after a crash", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", { schemaVersion: 1, id: "goal_1", projectId: "p1", kind: "product", status: "merging", rawInput: "x", specRevision: 1, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false, clarificationAnswers: [], clarificationQuestions: [], assumptions: [] });
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    const report = await recoverState({ store, git: {} as never, github: { inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "MERGED", mergedSha: "b".repeat(40) }) } as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged", mergedSha: "b".repeat(40) });
  });
  it("restores pr-open from a confirmed PR even when the goal write was lost", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", { schemaVersion: 1, id: "goal_1", projectId: "p1", kind: "product", status: "reviewing", rawInput: "x", specRevision: 1, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false, clarificationAnswers: [], clarificationQuestions: [], assumptions: [] });
    await store.write("effects", "effect_1", { ...effect("confirmed", "pr"), prNumber: 42 });
    await recoverState({ store, git: {} as never, github: {} as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "pr-open" });
  });
  it("repairs missing RSI cooldown from a persisted merge", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", { schemaVersion: 1, id: "goal_1", projectId: "p1", kind: "rsi", status: "merged", mergedAt: "2026-12-01T00:00:00.000Z", rawInput: "x", specRevision: 1, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false, clarificationAnswers: [], clarificationQuestions: [], assumptions: [] });
    await recoverState({ store, git: {} as never, github: {} as never, now: () => "2026-12-01T00:10:00.000Z" });
    expect(await store.read("rsi", "p1")).toMatchObject({ nextScanAt: "2026-12-01T01:00:00.000Z" });
  });
  it("finalizes an already-confirmed merge after the goal write was lost", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", { schemaVersion: 1, id: "goal_1", projectId: "p1", kind: "product", status: "merging", rawInput: "x", specRevision: 1, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false, clarificationAnswers: [], clarificationQuestions: [], assumptions: [] });
    await store.write("effects", "effect_1", { ...effect("confirmed", "merge"), sha: "b".repeat(40) });
    await recoverState({ store, git: {} as never, github: {} as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged", mergedSha: "b".repeat(40) });
  });
  it("never replays a confirmed merge", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("effects", "effect_1", effect("confirmed", "merge"));
    const github = { merge: vi.fn() };
    await recoverState({ store, git: {} as never, github: github as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(github.merge).not.toHaveBeenCalled();
  });
});
