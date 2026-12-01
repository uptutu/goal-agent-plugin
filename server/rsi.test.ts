import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StateStore } from "./state/store";
import { RsiController } from "./rsi";
import { localDateKey, mergeLesson, NightlyRunner, shouldPromote } from "./learning/nightly";
import type { ProjectConfig } from "../shared/model";

let store: StateStore;
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "learning-"))); });
const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };

describe("RSI", () => {
  it("persists a one-hour cooldown across controller instances", async () => {
    await store.write("rsi", "p1", { projectId: "p1", lastMergedAt: "2026-12-01T00:00:00.000Z", nextScanAt: "2026-12-01T01:00:00.000Z", lastStatus: "merged" });
    const scanner = vi.fn().mockResolvedValue([]);
    expect(await new RsiController({ store, goals: { create: vi.fn() } as never, scanner }).scanIfDue(project, "2026-12-01T00:59:59.000Z")).toMatchObject({ status: "cooling-down" });
    expect(scanner).not.toHaveBeenCalled();
    expect(await new RsiController({ store, goals: { create: vi.fn() } as never, scanner }).scanIfDue(project, "2026-12-01T01:00:00.000Z")).toMatchObject({ status: "no-action", nextScanAt: "2026-12-01T02:00:00.000Z" });
  });
  it("uses exponential backoff capped at six hours", async () => {
    await store.write("rsi", "p1", { projectId: "p1", nextScanAt: "2026-12-01T01:00:00.000Z", failures: 5 });
    const result = await new RsiController({ store, goals: { create: vi.fn() } as never, scanner: vi.fn().mockRejectedValue(new Error("down")) }).scanIfDue(project, "2026-12-01T01:00:00.000Z");
    expect(result).toMatchObject({ status: "backoff", nextScanAt: "2026-12-01T07:00:00.000Z" });
  });
});

describe("nightly learning", () => {
  const candidate = { rule: "Run tests before claiming done", reason: "Missing verification", evidenceRefs: ["commit:abc"] };
  it("counts distinct dates only", () => {
    let lesson = mergeLesson(null, candidate, "2026-12-01");
    lesson = mergeLesson(lesson, candidate, "2026-12-01");
    lesson = mergeLesson(lesson, candidate, "2026-12-02");
    expect(lesson.seenDates).toEqual(["2026-12-01", "2026-12-02"]);
    expect(shouldPromote(lesson)).toBe(false);
    expect(shouldPromote(mergeLesson(lesson, candidate, "2026-12-03"))).toBe(true);
  });
  it("uses IANA timezones across DST", () => {
    expect(localDateKey("2026-12-01T18:00:00.000Z", "Asia/Shanghai")).toBe("2026-12-02");
    expect(localDateKey("2026-03-08T06:30:00.000Z", "America/New_York")).toBe("2026-03-08");
  });
  it("shares one generation across concurrent nightly runs", async () => {
    const generate = vi.fn().mockResolvedValue({ summary: "quiet", dream: "rest", candidates: [], doneRight: [] });
    const runner = new NightlyRunner(store, generate);
    const [first, second] = await Promise.all([runner.run(project, "2026-12-01"), runner.run(project, "2026-12-01")]);
    expect(second).toEqual(first);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("is idempotent for a local date", async () => {
    const runner = new NightlyRunner(store, async () => ({ summary: "quiet", dream: "rest", candidates: [], doneRight: ["tests"] }));
    const first = await runner.run(project, "2026-12-01");
    expect(await runner.run(project, "2026-12-01")).toEqual(first);
  });
});
