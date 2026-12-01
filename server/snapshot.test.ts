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
});
