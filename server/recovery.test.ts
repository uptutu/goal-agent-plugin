import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StateStore } from "./state/store";
import { recoverState } from "./recovery";
import { workspaceStateKey } from "./workspaces/key";
import type { Effect } from "../shared/model";

function effect(status: Effect["status"], kind: Effect["kind"]): Effect {
  return { schemaVersion: 1, id: "effect_1", goalId: "goal_1", kind, status, branch: "goal/goal_1", prNumber: 42 };
}
function legacyGoal(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 1, id: "goal_1", projectId: "p1", kind: "product", status: "merging", rawInput: "x", specRevision: 1, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false, clarificationAnswers: [], clarificationQuestions: [], assumptions: [], ...overrides };
}
function workspaceGoal(overrides: Record<string, unknown> = {}) {
  const { projectId: _projectId, ...base } = legacyGoal(overrides);
  return { ...base, schemaVersion: 2, workspaceId: "wks_a" };
}
const staticDeliveries = (git: unknown, github: unknown) => (async () => ({ git, github })) as never;

describe("recovery", () => {
  it("confirms a push that succeeded before a crash", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "running" }));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    const git = { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
    const github = { inspectPr: vi.fn() };
    const deliveries = vi.fn(async () => ({ git, github }));
    const report = await recoverState({ store, deliveries: deliveries as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(deliveries).toHaveBeenCalledWith("goal_1");
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", sha: "a".repeat(40) });
  });
  it("blocks the goal when an effect cannot be reconciled", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "running" }));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    const report = await recoverState({ store, deliveries: staticDeliveries({ remoteHead: vi.fn().mockRejectedValue(new Error("offline")) }, {}), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.blockedGoals).toContain("goal_1");
  });
  it("finalizes a merge confirmed remotely after a crash", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    const report = await recoverState({ store, deliveries: staticDeliveries({}, { inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "MERGED", mergedSha: "b".repeat(40) }) }), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged", mergedSha: "b".repeat(40) });
  });
  it("restores pr-open from a confirmed PR even when the goal write was lost", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing" }));
    await store.write("effects", "effect_1", { ...effect("confirmed", "pr"), prNumber: 42 });
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "pr-open" });
  });
  it("repairs missing RSI cooldown from a persisted merge", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ kind: "rsi", status: "merged", mergedAt: "2026-12-01T00:00:00.000Z" }));
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:10:00.000Z" });
    expect(await store.read("rsi-cycles", workspaceStateKey("wks_a"))).toMatchObject({ workspaceId: "wks_a", nextScanAt: "2026-12-01T01:00:00.000Z" });
  });
  it("re-keys the repaired cooldown to the goal workspace in rsi-cycles", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ kind: "rsi", status: "merged", mergedAt: "2026-12-01T00:00:00.000Z" }));
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:10:00.000Z" });
    expect(await store.read("rsi-cycles", workspaceStateKey("wks_a"))).toMatchObject({ workspaceId: "wks_a", nextScanAt: "2026-12-01T01:00:00.000Z" });
    expect(await store.read("rsi-cycles", workspaceStateKey("wks_a"))).not.toHaveProperty("projectId");
    expect(await store.read("rsi", "wks_a")).toBeNull();
  });
  it("repairs the cooldown for a path-like workspace id without an unsafe key", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", { ...workspaceGoal({ kind: "rsi", status: "merged", mergedAt: "2026-12-01T00:00:00.000Z" }), workspaceId: "wks/path:like" });
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:10:00.000Z" });
    expect(await store.read("rsi-cycles", workspaceStateKey("wks/path:like"))).toMatchObject({ workspaceId: "wks/path:like", nextScanAt: "2026-12-01T01:00:00.000Z" });
    const cycles = await store.list<{ workspaceId?: string }>("rsi-cycles");
    expect(cycles.map((cycle) => cycle.workspaceId)).toEqual(["wks/path:like"]);
  });
  it("finalizes an already-confirmed merge after the goal write was lost", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", { ...effect("confirmed", "merge"), sha: "b".repeat(40) });
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged", mergedSha: "b".repeat(40) });
  });
  it("never replays a confirmed merge", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", effect("confirmed", "merge"));
    const github = { merge: vi.fn() };
    await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(github.merge).not.toHaveBeenCalled();
  });

  it("does not adopt an ownerless legacy RSI cycle at the goal's workspace key", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ kind: "rsi", status: "merged", mergedAt: "2026-12-01T00:00:00.000Z" }));
    const legacyCycle = { projectId: "wks_a", running: false, failures: 0, nextScanAt: "2026-11-30T00:00:00.000Z", lastStatus: "complete" };
    await store.write("rsi-cycles", workspaceStateKey("wks_a"), legacyCycle);
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:10:00.000Z" });
    expect(await store.read("rsi-cycles", workspaceStateKey("wks_a"))).toEqual(legacyCycle);
  });

  it("skips an effect whose Goal no longer exists instead of marking it unknown", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    const deliveries = vi.fn(async () => ({ git: { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) }, github: {} }));
    const report = await recoverState({ store, deliveries: deliveries as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(deliveries).not.toHaveBeenCalled();
    expect(report).toMatchObject({ recoveredLeases: 0, reconciledEffects: 0, blockedGoals: [] });
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
    expect(await store.list("events")).toEqual([]);
  });

  it("skips a lock whose Goal no longer exists instead of recovering it", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("locks", "goal_missing", { executionId: "exec_1", goalId: "goal_missing", step: "run", leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "pending" });
    const report = await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.recoveredLeases).toBe(0);
    expect(await store.read("locks", "goal_missing")).toMatchObject({ status: "pending" });
  });

  it("leaves ownerless legacy goals, effects, and locks read-only when projectId collides with a workspace", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", legacyGoal({ projectId: "wks_a", status: "running" }));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    await store.write("locks", "goal_1", { executionId: "exec_1", goalId: "goal_1", step: "run", leaseExpiresAt: "2026-12-01T00:00:00.000Z", status: "pending" });
    const deliveries = vi.fn(async () => ({ git: { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) }, github: {} }));
    const report = await recoverState({ store, deliveries: deliveries as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(deliveries).not.toHaveBeenCalled();
    expect(report).toMatchObject({ recoveredLeases: 0, reconciledEffects: 0, blockedGoals: [] });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "running" });
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
    expect(await store.read("locks", "goal_1")).toMatchObject({ status: "pending" });
    expect(await store.list("events")).toEqual([]);
  });

  it("does not finalize effects or repair cooldowns for ownerless legacy goals with colliding ids", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", legacyGoal({ projectId: "wks_a", status: "merging" }));
    await store.write("effects", "effect_1", { ...effect("confirmed", "merge"), sha: "b".repeat(40) });
    await store.write("goals", "goal_2", legacyGoal({ id: "goal_2", projectId: "wks_a", kind: "rsi", status: "merged", mergedAt: "2026-12-01T00:00:00.000Z" }));
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T00:10:00.000Z" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merging" });
    expect(await store.read("goals", "goal_2")).toMatchObject({ status: "merged" });
    expect(await store.list("rsi-cycles")).toEqual([]);
  });
});
