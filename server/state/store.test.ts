import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStateDir, StateStore } from "./store";

const original = process.env.GOAL_AGENT_STATE_DIR;
afterEach(() => {
  if (original === undefined) delete process.env.GOAL_AGENT_STATE_DIR;
  else process.env.GOAL_AGENT_STATE_DIR = original;
});

describe("resolveStateDir", () => {
  it("prefers an explicit override", () => {
    process.env.GOAL_AGENT_STATE_DIR = "/tmp/env";
    expect(resolveStateDir("/tmp/explicit")).toBe("/tmp/explicit");
  });
  it("uses the environment", () => {
    process.env.GOAL_AGENT_STATE_DIR = "/tmp/env";
    expect(resolveStateDir()).toBe("/tmp/env");
  });
  it("never uses a hard-coded path", () => {
    delete process.env.GOAL_AGENT_STATE_DIR;
    expect(resolveStateDir()).toBe("");
  });
});

it("compare-and-swap rejects stale writers", async () => {
  const store = new StateStore(await mkdtemp(join(tmpdir(), "goal-cas-")));
  await store.write("goals", "one", { status: "running", revision: 1 });
  expect(await store.compareAndSwap("goals", "one", (current: { status: string; revision: number } | null) => current?.revision === 0, { status: "paused", revision: 2 })).toBe(false);
  expect(await store.compareAndSwap("goals", "one", (current: { status: string; revision: number } | null) => current?.status === "running", { status: "paused", revision: 2 })).toBe(true);
  expect(await store.read("goals", "one")).toEqual({ status: "paused", revision: 2 });
});
