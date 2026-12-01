import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectConfig } from "../../shared/model";
import { StateStore } from "../state/store";
import { RsiScanCoordinator } from "./coordinator";

let store: StateStore;
const now = "2026-12-01T00:00:00.000Z";
const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-coordinator-"))); });

describe("RsiScanCoordinator", () => {
  it("serializes concurrent scans per project", async () => {
    let release: (value: { status: string }) => void = () => {};
    const scan = vi.fn().mockReturnValue(new Promise<{ status: string }>((resolve) => { release = resolve; }));
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    const first = coordinator.run(project, scan);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    const second = await coordinator.run(project, scan);
    expect(second.status).toBe("busy");
    expect(scan).toHaveBeenCalledTimes(1);
    release({ status: "complete" });
    await first;
  });
  it("uses the configured cooldown and backs off failures", async () => {
    const coordinator = new RsiScanCoordinator({ store, now: () => now });
    await coordinator.run(project, async () => ({ status: "complete" }));
    expect((await coordinator.run(project, async () => ({ status: "complete" }))).status).toBe("cooling-down");
    const later = new RsiScanCoordinator({ store, now: () => "2026-12-01T01:00:00.000Z" });
    const failed = await later.run(project, async () => ({ status: "failed" }));
    expect(failed.status).toBe("completed");
    expect(await store.read("rsi-cycles", "p1")).toMatchObject({ nextScanAt: "2026-12-01T02:00:00.000Z", lastStatus: "failed" });
    expect((await later.run(project, async () => ({ status: "complete" }))).status).toBe("backoff");
  });
});
