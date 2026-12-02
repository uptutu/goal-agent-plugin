import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RsiPolicySchema } from "../../shared/rsi-model";
import { projectScope, type ProjectConfig } from "../../shared/project";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { RsiScanCoordinator } from "./coordinator";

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

describe("RsiScanCoordinator", () => {
  it("serializes concurrent scans per workspace", async () => {
    let release: (value: { status: string }) => void = () => {};
    const scan = vi.fn().mockReturnValue(new Promise<{ status: string }>((resolve) => { release = resolve; }));
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const first = coordinator.run(workspaceA, scan);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    const second = await coordinator.run(workspaceA, scan);
    expect(second.status).toBe("busy");
    expect(scan).toHaveBeenCalledTimes(1);
    release({ status: "complete" });
    await first;
  });
  it("uses the configured cooldown and backs off failures", async () => {
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    await coordinator.run(workspaceA, async () => ({ status: "complete" }));
    expect((await coordinator.run(workspaceA, async () => ({ status: "complete" }))).status).toBe("cooling-down");
    const later = new RsiScanCoordinator({ store, now: () => "2026-12-01T01:00:00.000Z" });
    const failed = await later.run(workspaceA, async () => ({ status: "failed" }));
    expect(failed.status).toBe("completed");
    expect(await store.read("rsi-cycles", workspaceStateKey(SCOPE_A))).toMatchObject({ workspaceId: SCOPE_A, nextScanAt: "2026-12-01T02:00:00.000Z", lastStatus: "failed" });
    expect((await later.run(workspaceA, async () => ({ status: "complete" }))).status).toBe("backoff");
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
