import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StateStore } from "./state/store";
import { reconcileGoalEffects, recoverState } from "./recovery";
import { Scheduler } from "./scheduler";
import { DomainError } from "./errors";
import { workspaceStateKey } from "./workspaces/key";
import type { Effect, GoalRecord, WorkflowRun } from "../shared/model";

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
function run(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "verifying", agentIds: [], plan: [], currentStep: "verify", startedAt: "2026-12-01T00:00:00.000Z", ...overrides };
}
function githubMock(overrides: Record<string, unknown> = {}) {
  return { inspectPr: vi.fn().mockResolvedValue({ exists: false, state: "UNKNOWN" }), findPr: vi.fn().mockResolvedValue([]), createPr: vi.fn(), merge: vi.fn(), ...overrides };
}
const staticDeliveries = (git: unknown, github: unknown) => (async () => ({ git, github })) as never;

describe("recovery", () => {
  it("does not reopen a PR effect when inspecting its known number returns UNKNOWN", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "failed" }));
    await store.write("effects", "effect_1", { ...effect("pending", "pr"), sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const github = githubMock({
      inspectPr: vi.fn().mockResolvedValue({ exists: false, state: "UNKNOWN" }),
    });

    const result = await reconcileGoalEffects({
      store, goalId: "goal_1", deliveries: staticDeliveries({}, github), now: () => "2026-12-03T10:00:00.000Z",
    });

    expect(result.verifiedAbsent).toEqual([]);
    expect(result.blocked).toEqual([expect.objectContaining({ effectId: "effect_1" })]);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
  });

  it("keeps a push effect unknown when remote access reports repository not found", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "failed" }));
    await store.write("effects", "effect_1", effect("pending", "push"));
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const git = {
      remoteHead: vi.fn().mockRejectedValue(new DomainError("VERIFICATION_FAILED", "Repository not found")),
    };

    const result = await reconcileGoalEffects({
      store, goalId: "goal_1", deliveries: staticDeliveries(git, {}), now: () => "2026-12-03T10:00:00.000Z",
    });

    expect(result.verifiedAbsent).toEqual([]);
    expect(result.blocked).toEqual([expect.objectContaining({ effectId: "effect_1", reason: expect.stringContaining("Repository not found") })]);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
  });

  it("marks a push absent only when ls-remote successfully reports no branch", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "failed" }));
    await store.write("effects", "effect_1", effect("pending", "push"));
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const git = {
      remoteHead: vi.fn().mockRejectedValue(new DomainError("EFFECT_UNKNOWN", "Remote branch not found: goal/goal_1")),
    };
    const repository = "gitea.example/acme/widgets";
    const remoteUrl = `https://${repository}.git`;
    const github = githubMock({ bindRepository: vi.fn().mockResolvedValue(repository), gitRemote: vi.fn().mockResolvedValue(remoteUrl) });

    const result = await reconcileGoalEffects({
      store, goalId: "goal_1", deliveries: staticDeliveries(git, github), now: () => "2026-12-03T10:00:00.000Z",
    });

    expect(git.remoteHead).toHaveBeenCalledWith("goal/goal_1", undefined, remoteUrl);
    expect(result.verifiedAbsent).toEqual(["effect_1"]);
    expect(result.blocked).toEqual([]);
    expect(await store.read("effects", "effect_1")).toMatchObject({
      status: "failed", repository, reconciliation: { result: "verified-absent" },
    });
  });

  it("preserves a concurrent pause when explicit reconciliation confirms a merge", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    const goal = workspaceGoal({ status: "merging" });
    await store.write("goals", "goal_1", goal);
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    let finishInspection!: () => void;
    let inspectionStarted!: () => void;
    const started = new Promise<void>(resolve => { inspectionStarted = resolve; });
    const release = new Promise<void>(resolve => { finishInspection = resolve; });
    const github = githubMock({
      inspectPr: vi.fn(async () => {
        inspectionStarted();
        await release;
        return { exists: true, state: "MERGED", headSha: "a".repeat(40), mergedSha: "b".repeat(40) };
      }),
    });
    const reconciliation = reconcileGoalEffects({
      store, goalId: goal.id, deliveries: staticDeliveries({}, github), now: () => "2026-12-03T10:00:00.000Z",
    });
    await started;
    await store.write("goals", goal.id, { ...goal, status: "paused", pausedAt: "2026-12-03T10:00:00.000Z" });
    finishInspection();

    const result = await reconciliation;

    expect(result.confirmed).toEqual(["effect_1"]);
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "paused" });
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", sha: "b".repeat(40) });
  });

  it("does not overwrite a new canonical effect when stale remote reconciliation finishes", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "failed" }));
    await store.write("effects", "effect_1", { ...effect("pending", "push"), runId: "run_1", sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    let finishRemoteRead!: () => void;
    let remoteReadStarted!: () => void;
    const started = new Promise<void>(resolve => { remoteReadStarted = resolve; });
    const release = new Promise<void>(resolve => { finishRemoteRead = resolve; });
    const git = {
      remoteHead: vi.fn(async () => {
        remoteReadStarted();
        await release;
        return "a".repeat(40);
      }),
    };
    const reconciliation = reconcileGoalEffects({
      store, goalId: "goal_1", deliveries: staticDeliveries(git, {}), now: () => "2026-12-03T10:00:00.000Z",
    });
    await started;
    const replacement = { ...effect("pending", "push"), runId: "run_2", sha: "c".repeat(40) };
    await store.write("effects", "effect_1", replacement);
    finishRemoteRead();

    const result = await reconciliation;

    expect(result.confirmed).toEqual([]);
    expect(result.blocked).toEqual([expect.objectContaining({ reason: expect.stringContaining("GOAL_CHANGED") })]);
    expect(await store.read("effects", "effect_1")).toEqual(replacement);
  });

  it("confirms a push that succeeded before a crash", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "running" }));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const git = { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
    const github = githubMock();
    const deliveries = vi.fn(async () => ({ git, github }));
    const report = await recoverState({ store, deliveries: deliveries as never, now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(deliveries).toHaveBeenCalledWith("goal_1");
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", sha: "a".repeat(40) });
  });

  it("confirms a legacy push that carries the reviewed commit of the latest run", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing" }));
    await store.write("effects", "effect_1", effect("pending", "push"));
    await store.write("runs", "run_1", run({ attempt: 2, headSha: "a".repeat(40) }));
    const git = { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
    const report = await recoverState({ store, deliveries: staticDeliveries(git, githubMock()), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", sha: "a".repeat(40) });
  });

  it("blocks a legacy push that no run of the Goal reviewed", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing" }));
    await store.write("effects", "effect_1", effect("pending", "push"));
    const git = { remoteHead: vi.fn().mockResolvedValue("a".repeat(40)) };
    const report = await recoverState({ store, deliveries: staticDeliveries(git, githubMock()), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(0);
    expect(report.blockedGoals).toContain("goal_1");
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "blocked" });
  });
  it("blocks the goal when an effect cannot be reconciled", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "running" }));
    await store.write("effects", "effect_1", effect("unknown", "push"));
    const report = await recoverState({ store, deliveries: staticDeliveries({ remoteHead: vi.fn().mockRejectedValue(new Error("offline")) }, {}), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.blockedGoals).toContain("goal_1");
  });
  it("does not confirm a push whose branch carries another commit", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "running" }));
    await store.write("effects", "effect_1", { ...effect("pending", "push"), sha: "a".repeat(40) });
    const git = { remoteHead: vi.fn().mockResolvedValue("b".repeat(40)) };
    const report = await recoverState({ store, deliveries: staticDeliveries(git, {}), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(0);
    expect(report.blockedGoals).toContain("goal_1");
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
  });
  it("never throws on an unresolved effect of a paused Goal", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "paused" }));
    await store.write("effects", "effect_1", { ...effect("pending", "push"), sha: "a".repeat(40) });
    const git = { remoteHead: vi.fn().mockResolvedValue("b".repeat(40)) };
    const report = await recoverState({ store, deliveries: staticDeliveries(git, githubMock()), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.blockedGoals).toContain("goal_1");
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "paused" });
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
  });
  it("never throws on an unresolved effect of a settled Goal", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merged", mergedAt: "2026-12-01T00:00:00.000Z" }));
    await store.write("effects", "effect_1", { ...effect("pending", "push"), sha: "a".repeat(40) });
    const git = { remoteHead: vi.fn().mockResolvedValue("b".repeat(40)) };
    const report = await recoverState({ store, deliveries: staticDeliveries(git, githubMock()), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.blockedGoals).toContain("goal_1");
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged" });
  });
  it("finalizes a merge confirmed remotely after a crash", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const report = await recoverState({ store, deliveries: staticDeliveries({}, githubMock({ inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "MERGED", headSha: "a".repeat(40), mergedSha: "b".repeat(40) }) })), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged", mergedSha: "b".repeat(40) });
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "merged" });
  });

  it.each(["boot", "explicit"] as const)("repairs local merge bookkeeping after a %s recovery conflict without a lock", async mode => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    const goal = workspaceGoal({ status: "merging" });
    const reviewedSha = "a".repeat(40);
    const mergedSha = "b".repeat(40);
    const now = () => "2026-12-01T00:00:00.000Z";
    await store.write("goals", goal.id, goal);
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    await store.write("runs", "run_1", run({ headSha: reviewedSha }));
    const inspectPr = vi.fn().mockResolvedValue({ exists: true, state: "MERGED", headSha: reviewedSha, mergedSha });
    const deliveries = staticDeliveries({}, githubMock({ inspectPr }));
    const compareAndSwap = store.compareAndSwap.bind(store);
    let faultInjected = false;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, next) => {
      if (collection === "runs" && !faultInjected) {
        faultInjected = true;
        if (mode === "boot") throw new Error("temporary run write failure");
        await store.write("runs", id, { ...run({ headSha: reviewedSha }), agentIds: ["new_agent"] });
      }
      return compareAndSwap(collection, id, matches, next);
    });

    if (mode === "boot") {
      const report = await recoverState({ store, deliveries, now });
      expect(report.blockedGoals).toEqual([]);
      expect(report.pendingMergeSettlements).toEqual(["effect_1"]);
    } else {
      const result = await reconcileGoalEffects({ store, goalId: goal.id, deliveries, now });
      expect(result.confirmed).toEqual([]);
      expect(result.blocked).toEqual([expect.objectContaining({ reason: expect.stringContaining("local merge settlement") })]);
    }
    expect(faultInjected).toBe(true);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", sha: mergedSha });
    expect(await store.read("locks", goal.id)).toBeNull();

    const execute = vi.fn();
    const scheduler = new Scheduler({ store, services: { run: execute }, now });
    await scheduler.tick();
    await scheduler.stop();
    expect(await store.read("goals", goal.id)).toMatchObject({ status: "merged", mergedSha });
    expect(await store.read("runs", "run_1")).toMatchObject({
      status: "merged", finishedAt: now(), agentIds: mode === "boot" ? [] : ["new_agent"],
    });
    expect(inspectPr).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it("retries local settlement of a confirmed merge on explicit reconciliation without querying the remote", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    const goal = workspaceGoal({ status: "merging" });
    const mergedSha = "b".repeat(40);
    await store.write("goals", goal.id, goal);
    await store.write("effects", "effect_1", { ...effect("confirmed", "merge"), runId: "run_1", sha: mergedSha });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const deliveries = vi.fn().mockRejectedValue(new Error("remote unavailable"));

    const result = await reconcileGoalEffects({ store, goalId: goal.id, deliveries });

    expect(result.confirmed).toEqual(["effect_1"]);
    expect(result.blocked).toEqual([]);
    expect(deliveries).not.toHaveBeenCalled();
    expect(await store.read("goals", goal.id)).toMatchObject({ status: "merged", mergedSha });
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "merged" });
  });

  it("blocks a merge whose pull request carried another commit", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const report = await recoverState({ store, deliveries: staticDeliveries({}, githubMock({ inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "MERGED", headSha: "c".repeat(40), mergedSha: "b".repeat(40) }) })), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(0);
    expect(report.blockedGoals).toContain("goal_1");
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "blocked" });
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
  });
  it("settles only the run that carried the reviewed commit", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    await store.write("runs", "run_1", run({ attempt: 1, id: "run_1", headSha: "a".repeat(40) }));
    await store.write("runs", "run_2", run({ attempt: 2, id: "run_2", headSha: "c".repeat(40) }));
    const github = githubMock({ inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "MERGED", headSha: "c".repeat(40), mergedSha: "b".repeat(40) }) });
    await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("runs", "run_2")).toMatchObject({ status: "merged" });
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "verifying" });
  });
  it("settles only the newest attempt when retries share the reviewed commit", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "effect_1", effect("unknown", "merge"));
    await store.write("runs", "run_1", run({ attempt: 1, id: "run_1", headSha: "a".repeat(40) }));
    await store.write("runs", "run_2", run({ attempt: 2, id: "run_2", headSha: "a".repeat(40) }));
    const github = githubMock({ inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "MERGED", headSha: "a".repeat(40), mergedSha: "b".repeat(40) }) });
    await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("runs", "run_2")).toMatchObject({ status: "merged" });
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "verifying" });
  });
  it("repairs the run of a Goal that was merged before the crash lost the run update", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merged", mergedAt: "2026-12-01T00:00:00.000Z", mergedSha: "b".repeat(40) }));
    await store.write("effects", "effect_1", { ...effect("confirmed", "merge"), sha: "b".repeat(40) });
    await store.write("runs", "run_1", run({ attempt: 1, id: "run_1", headSha: "a".repeat(40) }));
    await store.write("runs", "run_2", run({ attempt: 2, id: "run_2", headSha: "c".repeat(40) }));
    await recoverState({ store, deliveries: staticDeliveries({}, githubMock()), now: () => "2026-12-01T00:00:00.000Z" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "merged", mergedSha: "b".repeat(40) });
    expect(await store.read("runs", "run_2")).toMatchObject({ status: "merged" });
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "verifying" });
  });
  it("finds the pull request by its head branch when the number is unknown", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing" }));
    await store.write("effects", "effect_1", { ...effect("pending", "pr"), prNumber: undefined, sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const github = githubMock({
      findPr: vi.fn().mockResolvedValue([{ number: 42, state: "OPEN", headSha: "a".repeat(40) }]),
      inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "OPEN", headSha: "a".repeat(40) }),
    });
    const report = await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(1);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed", prNumber: 42, sha: "a".repeat(40) });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "pr-open" });
  });
  it.each(["pr", "merge"] as const)("reads a numbered %s effect on the owning run's frozen base", async kind => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    const sha = "a".repeat(40);
    const repository = "gitea.example/acme/widgets";
    await store.write("goals", "goal_1", workspaceGoal({ status: kind === "pr" ? "reviewing" : "merging" }));
    await store.write("effects", "effect_1", { ...effect("pending", kind), runId: "run_1", sha, repository });
    await store.write("runs", "run_1", run({ headSha: sha, baseBranch: "frozen" }));
    await store.write("runs", "run_2", run({ id: "run_2", attempt: 2, headSha: sha, baseBranch: "different" }));
    const inspectPr = vi.fn().mockRejectedValue(new DomainError("EFFECT_UNKNOWN", "PR targets a different branch"));
    const bindRepository = vi.fn().mockResolvedValue(repository);
    const result = await reconcileGoalEffects({
      store, goalId: "goal_1", deliveries: staticDeliveries({}, githubMock({ bindRepository, inspectPr })),
    });
    expect(bindRepository).toHaveBeenCalledWith(repository);
    expect(inspectPr).toHaveBeenCalledWith(42, undefined, { branch: "goal/goal_1", base: "frozen" });
    expect(result.confirmed).toEqual([]);
    expect(result.verifiedAbsent).toEqual([]);
    expect(result.blocked).toEqual([expect.objectContaining({ effectId: "effect_1", kind })]);
  });
  it("blocks a pull request that carries another commit and never opens one", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing" }));
    await store.write("effects", "effect_1", { ...effect("pending", "pr"), prNumber: undefined, sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const github = githubMock({
      findPr: vi.fn().mockResolvedValue([{ number: 42, state: "OPEN", headSha: "c".repeat(40) }]),
      inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "OPEN", headSha: "c".repeat(40) }),
    });
    const report = await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(0);
    expect(report.blockedGoals).toContain("goal_1");
    expect(github.createPr).not.toHaveBeenCalled();
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "unknown" });
  });
  it("keeps a pull request that was never opened open for a retry", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing" }));
    await store.write("effects", "effect_1", { ...effect("pending", "pr"), prNumber: undefined, sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const github = githubMock({ findPr: vi.fn().mockResolvedValue([]) });
    const report = await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(0);
    expect(report.pendingEffects).toEqual(["effect_1"]);
    expect(report.blockedGoals).toEqual([]);
    expect(await store.read("effects", "effect_1")).toMatchObject({ status: "pending" });
    expect(await store.read("goals", "goal_1")).toMatchObject({ status: "reviewing" });
    expect(await store.list("events")).toContainEqual(expect.objectContaining({ action: "recovery.effect.pending", goalId: "goal_1" }));
  });

  /**
 * The effects of a Goal are read in the order of their ids, so the confirmed pull request is
 * applied before the confirmed push. The Goal may only move forward: a restart must not send
 * it back into the review, and the veto window it already had must survive.
 */
  it("keeps a Goal with a confirmed pull request and push in the pull-request stage", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "reviewing", mergeReadyAt: "2026-12-01T02:00:00.000Z" }));
    await store.write("effects", "goal_1-pr", { schemaVersion: 1, id: "goal_1-pr", goalId: "goal_1", kind: "pr", status: "confirmed", branch: "goal/goal_1", sha: "a".repeat(40), prNumber: 42 });
    await store.write("effects", "goal_1-push", { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    for (let restart = 0; restart < 2; restart++) {
      const report = await recoverState({ store, deliveries: staticDeliveries({}, githubMock()), now: () => "2026-12-01T00:00:00.000Z" });
      expect(report.blockedGoals).toEqual([]);
      expect(await store.read("goals", "goal_1")).toMatchObject({ status: "pr-open", mergeReadyAt: "2026-12-01T02:00:00.000Z" });
    }
  });

  it("blocks a merge that was issued but cannot be confirmed", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "merging" }));
    await store.write("effects", "goal_1-merge", { schemaVersion: 1, id: "goal_1-merge", goalId: "goal_1", kind: "merge", status: "pending", branch: "goal/goal_1", prNumber: 42, sha: "a".repeat(40) });
    await store.write("runs", "run_1", run({ headSha: "a".repeat(40) }));
    const github = githubMock({ inspectPr: vi.fn().mockResolvedValue({ exists: true, state: "OPEN", headSha: "a".repeat(40) }) });
    const report = await recoverState({ store, deliveries: staticDeliveries({}, github), now: () => "2026-12-01T00:00:00.000Z" });
    expect(report.reconciledEffects).toBe(0);
    expect(report.blockedGoals).toContain("goal_1");
    const goal = await store.read<{ status: string; blockedReason?: string }>("goals", "goal_1");
    expect(goal?.status).toBe("blocked");
    expect(goal?.blockedReason).toMatch(/merge/i);
    expect(goal?.blockedReason).toMatch(/#42/);
    expect(await store.read("effects", "goal_1-merge")).toMatchObject({ status: "unknown" });
    expect(await store.list("events")).toContainEqual(expect.objectContaining({ action: "recovery.blocked", goalId: "goal_1" }));
  });
  it("settles a Goal and its finished run after the merge that blocked recovery is confirmed", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    const goal = workspaceGoal({ status: "merging" });
    const sha = "a".repeat(40);
    const mergedSha = "b".repeat(40);
    const now = () => "2026-12-01T00:00:00.000Z";
    await store.write("goals", goal.id, goal);
    await store.write("effects", "effect_1", { ...effect("pending", "merge"), runId: "run_1", sha });
    await store.write("runs", "run_1", run({ headSha: sha }));
    const inspectPr = vi.fn().mockResolvedValueOnce({ exists: true, state: "OPEN", headSha: sha })
      .mockResolvedValueOnce({ exists: true, state: "MERGED", headSha: sha, mergedSha });
    const deliveries = staticDeliveries({}, githubMock({ inspectPr }));
    await recoverState({ store, deliveries, now });
    expect(await store.read("goals", goal.id)).toMatchObject({ status: "blocked" });
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "blocked", finishedAt: now() });

    const result = await reconcileGoalEffects({ store, goalId: goal.id, deliveries, now });

    expect(result.confirmed).toEqual(["effect_1"]);
    expect(result.blocked).toEqual([]);
    expect(await store.read("goals", goal.id)).toMatchObject({ status: "merged", mergedSha });
    expect(await store.read("goals", goal.id)).not.toHaveProperty("blockedReason");
    expect(await store.read("runs", "run_1")).toMatchObject({ status: "merged", currentStep: "done" });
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

  /**
   * A run that was in flight when the process died is reported and its lease is released, so the
   * Goal is continued from its recorded handles instead of waiting out an hour-long lease.
   */
  it("reports an interrupted execution and releases its lease", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "running" }));
    await store.write("locks", "goal_1", { executionId: "exec_1", goalId: "goal_1", step: "run", leaseExpiresAt: "2026-12-01T02:00:00.000Z", status: "pending" });
    const report = await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T01:00:00.000Z" });
    expect(report.interruptedExecutions).toEqual(["goal_1"]);
    expect(report.recoveredLeases).toBe(1);
    expect(await store.read("locks", "goal_1")).toMatchObject({ status: "unknown", leaseExpiresAt: "2026-12-01T01:00:00.000Z" });
    expect(await store.list("events")).toContainEqual(expect.objectContaining({ action: "recovery.execution.interrupted", goalId: "goal_1" }));
  });

  it("settles an unfinished run when recovery finds its Goal already stopped", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "canceled" }));
    await store.write("runs", "run_1", {
      schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1,
      status: "running", agentIds: [], plan: [], currentStep: "implement", startedAt: "2026-12-01T00:00:00.000Z",
    });
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T01:00:00.000Z" });
    expect(await store.read<WorkflowRun>("runs", "run_1"))
      .toMatchObject({ status: "canceled", stopReason: "Goal canceled", finishedAt: "2026-12-01T01:00:00.000Z" });
  });

  it("keeps a concurrent run update when startup settles a stopped Goal", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "canceled" }));
    const currentRun = run({ status: "running" });
    await store.write("runs", currentRun.id, currentRun);
    const swap = store.compareAndSwap.bind(store);
    vi.spyOn(store, "compareAndSwap").mockImplementationOnce(async (collection, id, matches, next) => {
      expect(collection).toBe("runs");
      await store.write(collection, id, { ...currentRun, agentIds: ["new_agent"] });
      return swap(collection, id, matches, next);
    });

    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T01:00:00.000Z" });

    expect(await store.read("runs", currentRun.id)).toMatchObject({
      status: "canceled", stopReason: "Goal canceled", agentIds: ["new_agent"], finishedAt: "2026-12-01T01:00:00.000Z",
    });
  });

  it("retries stopped run settlement on the scheduler after repeated startup conflicts", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    const goal = workspaceGoal({ status: "canceled" });
    const now = () => "2026-12-01T01:00:00.000Z";
    const currentRun = run({ status: "running" });
    await store.write("goals", goal.id, goal);
    await store.write("runs", currentRun.id, currentRun);
    const swap = store.compareAndSwap.bind(store);
    let conflicts = 0;
    const mockedSwap = vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, next) => {
      if (collection === "runs") {
        conflicts++;
        await store.write(collection, id, { ...currentRun, agentIds: [`agent_${conflicts}`] });
      }
      return swap(collection, id, matches, next);
    });

    const recovery = await recoverState({ store, deliveries: staticDeliveries({}, {}), now });
    mockedSwap.mockRestore();
    expect(recovery.pendingStoppedRunSettlements).toEqual([goal.id]);
    const execute = vi.fn();
    const scheduler = new Scheduler({ store, services: { run: execute }, now, pendingStoppedRunSettlements: recovery.pendingStoppedRunSettlements });
    await scheduler.tick();
    await scheduler.stop();

    expect(await store.read("runs", currentRun.id)).toMatchObject({
      status: "canceled", finishedAt: now(), agentIds: [`agent_${conflicts}`],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("never lets a settled Goal hold its Project with an hour-long lease", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "recovery-")));
    await store.write("goals", "goal_1", workspaceGoal({ status: "pr-open" }));
    await store.write("locks", "goal_1", { executionId: "exec_1", goalId: "goal_1", step: "run", leaseExpiresAt: "2026-12-01T02:00:00.000Z", status: "confirmed" });
    await recoverState({ store, deliveries: staticDeliveries({}, {}), now: () => "2026-12-01T01:00:00.000Z" });
    expect(await store.read("locks", "goal_1")).toMatchObject({ status: "confirmed", leaseExpiresAt: "2026-12-01T01:00:00.000Z" });
  });
});
