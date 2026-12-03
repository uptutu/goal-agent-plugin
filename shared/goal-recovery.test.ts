import { describe, expect, it } from "vitest";
import { recoveryActions } from "./goal-recovery";

const run = (status: string, overrides: Record<string, unknown> = {}) => ({
  id: "run_1",
  status,
  finishedAt: null,
  headSha: null,
  specHash: "spec_1",
  worktreePath: null,
  ...overrides,
});

describe("recoveryActions", () => {
  it.each(["paused", "blocked"] as const)("offers continue for an unfinished %s run", (status) => {
    const options = recoveryActions(
      { status, resumeStatus: "running", specHash: "spec_1" },
      run(status),
    );
    expect(options.find(option => option.action === "continue")).toMatchObject({ available: true });
  });

  it("offers continue for a paused pre-confirmation goal without an execution row", () => {
    const options = recoveryActions({ status: "paused", resumeStatus: "clarifying", specHash: null });
    expect(options.find(option => option.action === "continue")).toMatchObject({ available: true });
  });

  it.each(["approved", "ready"] as const)("offers continue into the original queue for a paused %s goal without a run", (resumeStatus) => {
    const options = recoveryActions({ status: "paused", resumeStatus, specHash: "spec_1" });
    expect(options.find(option => option.action === "continue")).toMatchObject({ available: true });
    expect(options.filter(option => option.action.startsWith("retry-")).every(option => !option.available)).toBe(true);
  });

  it.each(["failed", "canceled"] as const)("does not offer continue for a finished %s run", (status) => {
    const options = recoveryActions(
      { status: "failed", specHash: "spec_1" },
      run(status, { finishedAt: "2026-12-03T00:00:00.000Z" }),
    );
    expect(options.find(option => option.action === "continue")?.available).toBe(false);
  });

  it("does not offer continue for active or canceled goals", () => {
    const active = recoveryActions({ status: "running", specHash: "spec_1" }, run("running"));
    const canceled = recoveryActions({ status: "canceled", specHash: "spec_1" }, run("paused"));
    expect(active.find(option => option.action === "continue")?.available).toBe(false);
    expect(canceled.find(option => option.action === "continue")?.available).toBe(false);
  });

  it("only offers implementation retry while a canceled source may still have a live Agent", () => {
    const options = recoveryActions(
      { status: "failed", specHash: "spec_1" },
      run("canceled", {
        finishedAt: null,
        headSha: "a".repeat(40),
        worktreePath: "/repo/.worktrees/run_1",
        recoveryDeliveryAvailable: true,
      }),
    );

    expect(options.find(option => option.action === "retry-implementation")).toMatchObject({ available: true });
    expect(options.find(option => option.action === "retry-verification")).toMatchObject({
      available: false,
      reason: expect.stringContaining("confirmed stopped"),
    });
    expect(options.find(option => option.action === "retry-delivery")).toMatchObject({
      available: false,
      reason: expect.stringContaining("confirmed stopped"),
    });
  });

  it("accepts nullable snapshot fields without a fabricated model record", () => {
    const options = recoveryActions(
      { status: "paused", resumeStatus: "verifying", archivedAt: null, deletedAt: null, specHash: "spec_1" },
      { id: "run_1", status: "blocked", finishedAt: null, headSha: "a".repeat(40), specHash: "spec_1", worktreePath: "/repo/.worktrees/run_1" },
    );
    expect(options.find(option => option.action === "continue")).toMatchObject({ available: true });
  });

  it("does not offer delivery retry for a verify failure with only a recorded HEAD", () => {
    const options = recoveryActions(
      { status: "failed", specHash: "spec_1" },
      run("failed", {
        currentStep: "verify",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        worktreePath: "/repo/.worktrees/run_1",
        recoveryDeliveryAvailable: false,
      }),
    );
    expect(options.find(option => option.action === "retry-delivery")).toMatchObject({ available: false });
  });

  it("offers delivery retry only when the server confirms its prerequisites", () => {
    const options = recoveryActions(
      { status: "failed", specHash: "spec_1" },
      run("failed", {
        headSha: "a".repeat(40),
        worktreePath: "/repo/.worktrees/run_1",
        recoveryDeliveryAvailable: true,
      }),
    );
    expect(options.find(option => option.action === "retry-delivery")).toMatchObject({ available: true });
  });
});
