import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RsiPolicySchema } from "../../shared/rsi-model";
import { projectScope, type ProjectConfig } from "../../shared/project";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { RsiScanCoordinator, type RsiCycleState } from "./coordinator";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");
const SCOPE_PATH = projectScope("proj/path:like");

let store: StateStore;
const now = "2026-12-01T00:00:00.000Z";
function workspace(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    schemaVersion: 3, scope: SCOPE_A, projectId: "proj_a", repoPath: "/repo", baseBranch: "main",
    bindingVersion: 1, boundAt: now, lastSeenAt: now,
    provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk",
    nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60,
    rsiPolicy: RsiPolicySchema.parse({}), paused: false, conflictReason: null, kind: "git", ...overrides,
  };
}
const workspaceA = workspace();
const workspaceB = workspace({ scope: SCOPE_B });
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-coordinator-"))); });

function holdScan() {
  let enter = () => {};
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let finish: (report: { status: string }) => void = () => {};
  const pending = new Promise<{ status: string }>((resolve) => { finish = resolve; });
  const scan = vi.fn(() => {
    enter();
    return pending;
  });
  return { entered, finish, scan };
}

describe("RsiScanCoordinator", () => {
  it("serializes concurrent scans per workspace", async () => {
    const { entered, finish, scan } = holdScan();
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const first = coordinator.run(workspaceA, scan);
    await entered;
    const second = await coordinator.run(workspaceA, scan);
    expect(second.status).toBe("busy");
    expect(scan).toHaveBeenCalledTimes(1);
    finish({ status: "complete" });
    await first;
  });

  it("awaits settlement callbacks before admitting another scan at zero cooldown", async () => {
    const project = workspace({ rsiCooldownMinutes: 0 });
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const competing = new RsiScanCoordinator({ store: new StateStore(store.root), now: () => now });
    const scan = vi.fn(async () => ({ status: "complete" }));
    let enter = () => {};
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let finish = () => {};
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const onSettled = vi.fn(() => {
      enter();
      return pending;
    });

    const first = coordinator.run(project, scan, onSettled);
    await entered;
    try {
      expect(onSettled).toHaveBeenCalledWith({ status: "complete", nextScanAt: now });
      expect(await competing.run(project, scan)).toEqual({ status: "busy" });
      expect(scan).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await first;
    }
    expect(await competing.run(project, scan)).toMatchObject({ status: "completed" });
  });

  it("holds the lease past the default expiry through the configured scan deadline", async () => {
    const project = workspace({ rsiPolicy: RsiPolicySchema.parse({ maxScanDurationMs: 900_000 }) });
    const { entered, finish, scan } = holdScan();
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const first = coordinator.run(project, scan);
    await entered;
    expect(await store.read("rsi-cycles", workspaceStateKey(SCOPE_A))).toMatchObject({
      leaseExpiresAt: "2026-12-01T00:16:00.000Z",
    });

    const later = new RsiScanCoordinator({ store, now: () => "2026-12-01T00:14:59.000Z" });
    const competingScan = vi.fn(async () => ({ status: "complete" }));
    expect(await later.run(project, competingScan)).toEqual({ status: "busy" });
    expect(competingScan).not.toHaveBeenCalled();
    finish({ status: "complete" });
    await first;
  });

  it("blocks same-process scans after lease expiry until the scan settles", async () => {
    const { entered, finish, scan } = holdScan();
    let time = now;
    const coordinator = new RsiScanCoordinator({ store, now: () => time });
    const first = coordinator.run(workspaceA, scan);
    await entered;
    time = "2026-12-01T00:30:00.000Z";
    const other = new RsiScanCoordinator({ store: new StateStore(store.root), now: () => time });
    const competingScan = vi.fn(async () => ({ status: "complete" }));
    expect(await other.run(workspaceA, competingScan)).toEqual({ status: "busy" });
    expect(competingScan).not.toHaveBeenCalled();

    finish({ status: "complete" });
    await first;
    expect(await other.run(workspaceA, competingScan)).toEqual({ status: "cooling-down", nextScanAt: "2026-12-01T01:30:00.000Z" });
  });

  it("keeps an in-flight scan serialized and preserves a racing merge cooldown", async () => {
    const { entered, finish, scan } = holdScan();
    let time = now;
    const coordinator = new RsiScanCoordinator({ store, now: () => time });
    const first = coordinator.run(workspaceA, scan);
    await entered;

    time = "2026-12-01T00:01:00.000Z";
    await coordinator.onMerged(SCOPE_A, time, 120);
    const key = workspaceStateKey(SCOPE_A);
    const merged = { nextScanAt: "2026-12-01T02:01:00.000Z", lastStatus: "merged", lastMergedAt: time, failures: 0 };
    expect(await store.read("rsi-cycles", key)).toMatchObject({ ...merged, running: true });
    expect(await coordinator.run(workspaceA, async () => ({ status: "complete" }))).toEqual({ status: "busy" });

    const report = { status: "failed", unavailable: ["Provider offline"] };
    finish(report);
    expect(await first).toEqual({ status: "completed", report: { ...report, nextScanAt: merged.nextScanAt } });
    expect(await store.read("rsi-cycles", key)).toMatchObject({ ...merged, running: false });
    expect(await coordinator.run(workspaceA, async () => ({ status: "complete" }))).toEqual({ status: "cooling-down", nextScanAt: merged.nextScanAt });
  });

  it("retries failed scan settlement if a merge wins the state CAS", async () => {
    const { entered, finish, scan } = holdScan();
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const first = coordinator.run(workspaceA, async () => {
      await scan();
      throw new Error("Scan callback failed");
    });
    const rejected = expect(first).rejects.toThrow("Scan callback failed");
    await entered;

    let readSnapshot = () => {};
    const snapshotRead = new Promise<void>((resolve) => { readSnapshot = resolve; });
    let resumeSettlement = () => {};
    const settlementPaused = new Promise<void>((resolve) => { resumeSettlement = resolve; });
    const read = store.read.bind(store);
    vi.spyOn(store, "read").mockImplementationOnce(async (collection, key) => {
      const current = await read(collection, key);
      readSnapshot();
      await settlementPaused;
      return current;
    });

    finish({ status: "failed" });
    await snapshotRead;
    const other = new RsiScanCoordinator({ store: new StateStore(store.root), now: () => now });
    await other.onMerged(SCOPE_A, now, 120);
    resumeSettlement();
    await rejected;
    expect(await store.read("rsi-cycles", workspaceStateKey(SCOPE_A))).toMatchObject({
      running: false, nextScanAt: "2026-12-01T02:00:00.000Z", lastStatus: "merged", failures: 0,
    });
  });

  it("ignores stale completion after lease takeover and a merge", async () => {
    const old = holdScan();
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const onSettled = vi.fn();
    const stale = coordinator.run(workspaceA, old.scan, onSettled);
    await old.entered;

    const time = "2026-12-01T00:30:00.000Z";
    const key = workspaceStateKey(SCOPE_A);
    const expired = await store.read<RsiCycleState>("rsi-cycles", key);
    await store.write("rsi-cycles", key, {
      ...expired, leaseId: "replacement-lease", lastStartedAt: time, leaseExpiresAt: "2026-12-01T00:41:00.000Z",
    });
    const successor = new RsiScanCoordinator({ store, now: () => time });
    await successor.onMerged(SCOPE_A, time, 120);
    const merged = await store.read("rsi-cycles", key);
    const nextScanAt = "2026-12-01T02:30:00.000Z";
    expect(merged).toMatchObject({ running: true, lastStatus: "merged", nextScanAt, leaseId: "replacement-lease" });

    const report = { status: "failed" };
    old.finish(report);
    expect(await stale).toEqual({ status: "completed", report: { ...report, nextScanAt } });
    expect(onSettled).not.toHaveBeenCalled();
    expect(await store.read("rsi-cycles", key)).toEqual(merged);
  });

  it("uses the configured cooldown and backs off failures", async () => {
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    await coordinator.run(workspaceA, async () => ({ status: "complete" }));
    expect((await coordinator.run(workspaceA, async () => ({ status: "complete" }))).status).toBe("cooling-down");
    const later = new RsiScanCoordinator({ store, now: () => "2026-12-01T01:00:00.000Z" });
    const onSettled = vi.fn();
    const failed = await later.run(workspaceA, async () => ({ status: "failed", nextScanAt: now }), onSettled);
    expect(failed).toEqual({ status: "completed", report: { status: "failed", nextScanAt: "2026-12-01T02:00:00.000Z" } });
    expect(onSettled).toHaveBeenCalledWith({ status: "failed", nextScanAt: "2026-12-01T02:00:00.000Z" });
    expect(await store.read("rsi-cycles", workspaceStateKey(SCOPE_A))).toMatchObject({ workspaceId: SCOPE_A, nextScanAt: "2026-12-01T02:00:00.000Z", lastStatus: "failed" });
    expect((await later.run(workspaceA, async () => ({ status: "complete" }))).status).toBe("backoff");
  });
  it("retains partial reports and clears failure backoff", async () => {
    const project = workspace({ rsiCooldownMinutes: 90 });
    const first = new RsiScanCoordinator({ store, now: () => now });
    await first.run(project, async () => ({ status: "failed" }));
    const later = new RsiScanCoordinator({ store, now: () => "2026-12-01T01:00:00.000Z" });
    const report = { status: "incomplete", unavailable: ["Some dimensions were skipped"], nextScanAt: "2026-12-01T02:00:00.000Z" };
    expect(await later.run(project, async () => report)).toEqual({
      status: "completed", report: { ...report, nextScanAt: "2026-12-01T02:30:00.000Z" },
    });
    expect(await store.read("rsi-cycles", workspaceStateKey(SCOPE_A))).toMatchObject({
      failures: 0, lastStatus: "incomplete", nextScanAt: "2026-12-01T02:30:00.000Z",
    });
    expect((await later.run(project, async () => ({ status: "complete" }))).status).toBe("cooling-down");
  });
  it("keeps cooldown state independent per workspace", async () => {
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    await coordinator.onMerged(SCOPE_A, now, 60);
    const result = await coordinator.run(workspaceB, async () => ({ status: "complete" }));
    expect(result.status).not.toBe("cooling-down");
    expect(result.status).toBe("completed");
    expect((await coordinator.run(workspaceA, async () => ({ status: "complete" }))).status).toBe("cooling-down");
  });
  it("never adopts or overwrites an ownerless legacy cycle through a colliding project id", async () => {
    const key = workspaceStateKey(SCOPE_A);
    const legacy = { projectId: SCOPE_A, running: false, failures: 0, nextScanAt: "2026-12-01T03:00:00.000Z", lastStatus: "complete" };
    await store.write("rsi-cycles", key, legacy);
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const scan = vi.fn(async () => ({ status: "complete" }));
    expect((await coordinator.run(workspaceA, scan)).status).toBe("ownerless");
    await coordinator.onMerged(SCOPE_A, now, 60);
    expect(scan).not.toHaveBeenCalled();
    expect(await store.read("rsi-cycles", key)).toEqual(legacy);
  });

  it("keys cooldown state with workspaceStateKey for path-like workspace ids", async () => {
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    await coordinator.onMerged(SCOPE_PATH, now, 60);
    expect(await store.read("rsi-cycles", workspaceStateKey(SCOPE_PATH))).toMatchObject({ workspaceId: SCOPE_PATH, lastStatus: "merged" });
    const result = await coordinator.run(workspace({ scope: SCOPE_PATH }), async () => ({ status: "complete" }));
    expect(result.status).toBe("cooling-down");
  });
});
