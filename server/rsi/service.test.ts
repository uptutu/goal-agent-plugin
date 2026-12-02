import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, type GoalRecord } from "../../shared/model";
import { RsiOpportunitySchema, RsiPolicySchema, RsiReportSchema, type RsiOpportunity, type RsiReport } from "../../shared/rsi-model";
import { projectScope, type ProjectConfig } from "../../shared/project";
import { GoalService } from "../goals/service";
import { StateStore } from "../state/store";
import { OpportunityService } from "./opportunities";
import { ProjectRsiService } from "./service";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");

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
const policy = RsiPolicySchema.parse({ enabled: true, allowedOpportunityTypes: ["logic"], allowedPaths: ["src/**"], allowLogicFixes: true });
function goal(overrides: Record<string, unknown> = {}): GoalRecord {
  return GoalRecordSchema.parse({ schemaVersion: 2, id: "goal_a", workspaceId: SCOPE_A, status: "running", rawInput: "Goal", createdAt: now, ...overrides });
}
function opportunity(overrides: Partial<RsiOpportunity> = {}): RsiOpportunity {
  return RsiOpportunitySchema.parse({
    schemaVersion: 1, id: "o1", workspaceId: SCOPE_A, dimension: "logic", type: "logic", title: "Fix export", summary: "Empty input fails",
    evidence: [{ kind: "test", ref: "test", summary: "reproduced" }], acceptance: [{ id: "ac1", description: "regression passes", kind: "objective_gate", command: ["npm", "test"] }, { id: "red1", description: "old behavior fails", kind: "red", command: ["npm", "test"], baselineExpectedExitCode: 1, baselineExpectedOutput: "export regression" }],
    paths: ["src/export.ts"], risk: "low", confidence: 0.9, value: 0.8, urgency: 0.5, effort: 0.3, goalAlignment: 0.9,
    baselineSha: "a".repeat(40), evidenceAt: now, fingerprint: "fp", createdAt: now, updatedAt: now, ...overrides,
  });
}
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-service-"))); });

describe("ProjectRsiService", () => {
  it("persists a report and at most one auto implementation per scan", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const create = vi.spyOn(goals, "create");
    const report = RsiReportSchema.parse({ schemaVersion: 1, id: "report1", workspaceId: SCOPE_A, trigger: "weekly", status: "complete", dimensions: [], opportunityIds: ["o1", "o2"], opportunities: [opportunity(), opportunity({ id: "o2", title: "Fix second", fingerprint: "fp2" })], startedAt: now, finishedAt: now });
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn().mockResolvedValue(report) } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await service.scan(workspaceA, "weekly", []);
    expect(await store.list("rsi-reports")).toHaveLength(1);
    expect(await store.list("opportunities")).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "proposed" }),
      expect.objectContaining({ status: "executing" }),
    ]));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: SCOPE_A }), expect.anything());
  });

  it("scans only goals from the selected workspace", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const goalA = goal({ id: "goal_a", workspaceId: SCOPE_A });
    const goalB = goal({ id: "goal_b", workspaceId: SCOPE_B });
    const goalLegacy = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_legacy", projectId: SCOPE_A, status: "running", rawInput: "Legacy", createdAt: now });
    const report = RsiReportSchema.parse({ schemaVersion: 1, id: "report1", workspaceId: SCOPE_A, trigger: "manual", status: "complete", dimensions: [], opportunityIds: [], opportunities: [], startedAt: now, finishedAt: now });
    const analysis = { run: vi.fn().mockResolvedValue(report) };
    const service = new ProjectRsiService({ store, goals, analysis: analysis as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });
    await service.scan(workspaceA, "manual", [goalA, goalB, goalLegacy]);
    expect(analysis.run).toHaveBeenCalledWith(expect.objectContaining({ workspace: workspaceA, goals: [goalA] }));
    expect((await store.list("rsi-reports"))[0]).toMatchObject({ workspaceId: SCOPE_A });
  });

  it("runs non-Git analysis without a baseline and never auto-executes its opportunities", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const create = vi.spyOn(goals, "create");
    const headSha = vi.fn(async () => { throw new Error("Git baseline must not be read"); });
    const report = RsiReportSchema.parse({
      schemaVersion: 1, id: "report_directory", workspaceId: SCOPE_A, trigger: "manual", status: "complete",
      dimensions: [], opportunityIds: ["o_directory"], opportunities: [opportunity({ id: "o_directory", fingerprint: "fp_directory" })], startedAt: now, finishedAt: now,
    });
    const analysis = { run: vi.fn().mockResolvedValue(report) };
    const service = new ProjectRsiService({
      store, goals, analysis: analysis as never, opportunities: new OpportunityService({ store, now: () => now }), policy,
      trustedCommands: [["npm", "test"]], headSha, analysisMode: "directory", now: () => now,
    });

    await service.scan(workspaceA, "manual", []);

    expect(headSha).not.toHaveBeenCalled();
    expect(analysis.run).toHaveBeenCalledWith(expect.objectContaining({ analysisMode: "directory", headSha: undefined }));
    expect(create).not.toHaveBeenCalled();
    expect(await store.list("goals")).toEqual([]);
    expect(await store.list("opportunities")).toEqual([expect.objectContaining({ workspaceId: SCOPE_A, status: "proposed" })]);
  });

  it("persists a failed report when analysis throws", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn().mockRejectedValue(new Error("provider down")) } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await expect(service.scan(workspaceA, "manual", [])).resolves.toMatchObject({ status: "failed", unavailable: [expect.stringMatching(/provider down/i)] });
    expect(await store.list("rsi-reports")).toContainEqual(expect.objectContaining({ status: "failed", workspaceId: SCOPE_A, unavailable: [expect.stringContaining("provider down")] }));
  });
  it("keeps non-auto opportunities in the backlog", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const report = RsiReportSchema.parse({ schemaVersion: 1, id: "report1", workspaceId: SCOPE_A, trigger: "weekly", status: "complete", dimensions: [], opportunityIds: ["o1"], opportunities: [opportunity({ type: "feature", dimension: "feature" })], startedAt: now, finishedAt: now });
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn().mockResolvedValue(report) } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await service.scan(workspaceA, "weekly", []);
    expect(await store.list("opportunities")).toContainEqual(expect.objectContaining({ status: "proposed" }));
  });

  it("retains analysis and leaves a proposal when the Git baseline changes during the scan", async () => {
    const headSha = vi.fn().mockResolvedValueOnce("a".repeat(40)).mockResolvedValue("b".repeat(40));
    const goals = new GoalService({ store, clock: () => now });
    const report = RsiReportSchema.parse({
      schemaVersion: 1, id: "report1", workspaceId: SCOPE_A, trigger: "manual", status: "complete",
      opportunities: [opportunity()], startedAt: now, finishedAt: now,
    });
    const service = new ProjectRsiService({
      store, goals, analysis: { run: vi.fn().mockResolvedValue(report) } as never,
      opportunities: new OpportunityService({ store }), policy, headSha, trustedCommands: [["npm", "test"]],
    });
    const result = await service.scan(workspaceA, "manual", []);
    expect(result).toMatchObject({ status: "complete", opportunities: [{ status: "proposed", baselineSha: "a".repeat(40) }] });
    expect(result.unresolvedQuestions).toEqual([expect.stringContaining("evidence is stale")]);
    expect(await goals.list()).toEqual([]);
  });

  it("uses confirmed source Goal versions and same-project dependencies before handoff", async () => {
    const goals = new GoalService({ store });
    const headSha = "a".repeat(40);
    const source = goal({ id: "parent_goal", specRevision: 4 });
    await store.write("goals", source.id, source);
    const dependency = opportunity({ id: "dep", workspaceId: SCOPE_B, status: "merged" });
    await store.write("opportunities", dependency.id, dependency);
    const service = new ProjectRsiService({ store, goals, analysis: {} as never, opportunities: new OpportunityService({ store }), policy });
    const candidate = opportunity({ sourceGoalId: source.id, goalRevision: 4, dependencies: [dependency.id] });
    await expect(service.validateHandoff(candidate, workspaceA, headSha)).rejects.toThrow(/dependencies/i);
    await store.write("opportunities", dependency.id, { ...dependency, workspaceId: SCOPE_A });
    await expect(service.validateHandoff(candidate, workspaceA, headSha)).resolves.toBeUndefined();
    await expect(service.validateHandoff({ ...candidate, goalRevision: 3 }, workspaceA, headSha)).rejects.toMatchObject({ code: "GOAL_CHANGED" });
    await expect(service.validateHandoff(candidate, workspace({ kind: "non_git" }), undefined)).rejects.toThrow(/active Git project/i);
  });

  it("keeps an unevaluable finding at discovered", async () => {
    const candidate = opportunity({ acceptance: [] });
    const analysis = { run: vi.fn().mockResolvedValue(RsiReportSchema.parse({
      schemaVersion: 1, id: "weak", workspaceId: SCOPE_A, trigger: "manual", status: "complete",
      opportunities: [candidate], startedAt: now, finishedAt: now,
    })) };
    const goals = new GoalService({ store });
    const service = new ProjectRsiService({ store, goals, analysis: analysis as never, opportunities: new OpportunityService({ store }), policy, headSha: async () => candidate.baselineSha! });
    expect(await service.scan(workspaceA, "manual", [])).toMatchObject({ opportunities: [{ status: "discovered" }] });
    expect(await goals.list()).toEqual([]);
  });

  it("rechecks automatic authorization at dispatch and honors an explicit manual takeover", async () => {
    const goals = new GoalService({ store });
    const service = new ProjectRsiService({ store, goals, analysis: {} as never, opportunities: new OpportunityService({ store }), policy, trustedCommands: [["npm", "test"]] });
    const head = "a".repeat(40);
    const candidate = opportunity({ status: "executing", goalId: "rsi_goal", approvedBy: "goal-agent" });
    await expect(service.validateExecution(candidate, workspace({ rsiPolicy: policy }), head)).resolves.toBeUndefined();
    await expect(service.validateExecution(candidate, workspaceA, head)).rejects.toMatchObject({ code: "PERMISSION_REQUIRED" });
    await expect(service.validateExecution({ ...candidate, approvedBy: "paseo-client" }, workspaceA, head)).resolves.toBeUndefined();
  });

  it("creates the auto-implementation goal in the opportunity's own workspace", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const create = vi.spyOn(goals, "create");
    const owned = opportunity({ id: "o_b", workspaceId: SCOPE_B, status: "approved" });
    await store.write("opportunities", owned.id, owned);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await service.executeOpportunity(owned);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: SCOPE_B }), expect.anything());
  });

  it("does not reconcile an ownerless legacy opportunity through its colliding project id", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const ownedGoal = goal({ id: "goal_owned" });
    await store.write("goals", ownedGoal.id, ownedGoal);
    const legacy = opportunity({ id: "o_legacy_reconcile", workspaceId: undefined, projectId: SCOPE_A, status: "executing", goalId: ownedGoal.id });
    await store.write("opportunities", legacy.id, legacy);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });
    await service.reconcileGoal(ownedGoal.id, "verifying");
    expect(await store.read("opportunities", legacy.id)).toMatchObject({ status: "executing" });
  });

  it("never executes an ownerless legacy opportunity through a colliding workspace id", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const create = vi.spyOn(goals, "create");
    const legacy = opportunity({ id: "o_legacy", workspaceId: undefined, projectId: SCOPE_A, status: "approved" });
    await store.write("opportunities", legacy.id, legacy);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });
    await expect(service.executeOpportunity(legacy)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(create).not.toHaveBeenCalled();
    expect(await store.read("opportunities", legacy.id)).toMatchObject({ status: "approved" });
  });

  /**
   * `index.server.ts` builds a non-scan service whose `policy` and `headSha` both throw, because RSI
   * policy is Workspace-owned and that service is not bound to a Workspace — supplying either would
   * be a guess at some other Workspace's policy. This pins that neither path reads them, so the
   * throwing dependencies can never surface on a real call.
   */
  it("reads neither policy nor baseline SHA outside a scan", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const owned = opportunity({ id: "o_c", workspaceId: SCOPE_B, status: "approved" });
    await store.write("opportunities", owned.id, owned);
    const throwing = () => { throw new Error("only available during scans"); };
    const service = new ProjectRsiService({
      store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }),
      policy: throwing, trustedCommands: [["npm", "test"]], headSha: async () => throwing(), now: () => now,
    });
    const goal = await service.executeOpportunity(owned);
    await store.write("goals", goal.id, { ...goal, status: "verifying" });
    await expect(service.reconcileGoal(goal.id, "verifying")).resolves.toBeUndefined();
    expect(await store.read<{ status: string }>("opportunities", owned.id)).toMatchObject({ status: "verifying" });
  });

  /**
   * A Goal that merged without the opportunity ever reaching `verifying` still leaves the
   * opportunity in the stage the outcome describes. The synchronisation advances one legal step
   * at a time, so the skipped stage is filled in rather than jumped over.
   */
  it("advances an opportunity through the stages its Goal skipped", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const ownedGoal = goal({ id: "goal_a", status: "merged" });
    await store.write("goals", ownedGoal.id, ownedGoal);
    const owned = opportunity({ id: "o_exec", status: "executing", goalId: ownedGoal.id });
    await store.write("opportunities", owned.id, owned);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });

    await service.reconcileGoal(ownedGoal.id, "merged");

    expect(await store.read("opportunities", owned.id)).toMatchObject({ status: "merged", goalId: ownedGoal.id });
  });

  it("changes nothing when the outcome is synchronised twice", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const ownedGoal = goal({ id: "goal_a", status: "merged" });
    await store.write("goals", ownedGoal.id, ownedGoal);
    const owned = opportunity({ id: "o_exec", status: "executing", goalId: ownedGoal.id });
    await store.write("opportunities", owned.id, owned);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });

    await service.reconcileGoal(ownedGoal.id, "merged");
    const events = (await store.list("events")).length;
    await service.reconcileGoal(ownedGoal.id, "merged");

    expect(await store.read("opportunities", owned.id)).toMatchObject({ status: "merged" });
    expect((await store.list("events")).length).toBe(events);
  });

  it("invalidates the opportunity of a Goal that failed", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const ownedGoal = goal({ id: "goal_a", status: "failed" });
    await store.write("goals", ownedGoal.id, ownedGoal);
    const owned = opportunity({ id: "o_exec", status: "executing", goalId: ownedGoal.id });
    await store.write("opportunities", owned.id, owned);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });

    await expect(service.reconcileGoal(ownedGoal.id, "failed")).resolves.toBeUndefined();

    expect(await store.read("opportunities", owned.id)).toMatchObject({ status: "invalid" });
  });

  it("links the opportunity to its Goal before the handoff", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const owned = opportunity({ id: "o_b", status: "approved" });
    await store.write("opportunities", owned.id, owned);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });

    const created = await service.executeOpportunity(owned);

    expect(await store.read("opportunities", owned.id)).toMatchObject({ goalId: created.id });
  });

  it("confirms one Goal when approval handoff runs concurrently", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const owned = opportunity({ id: "o_concurrent", status: "approved", risk: "high", sourceGoalId: "parent" });
    await store.write("opportunities", owned.id, owned);
    const opportunities = new OpportunityService({ store, now: () => now });
    const service = new ProjectRsiService({ store, goals, analysis: {} as never, opportunities, policy });

    const [first, second] = await Promise.all([service.executeOpportunity(owned), service.executeOpportunity(owned)]);

    expect(second.id).toBe(first.id);
    expect(await goals.list()).toEqual([expect.objectContaining({ id: first.id, kind: "rsi", parentGoalId: "parent", riskLevel: "high", status: "approved" })]);
    const events = await store.list<{ action: string }>("events");
    expect(events.filter(event => event.action === "goal.confirm")).toHaveLength(1);
  });

  it("serializes a rejection against Goal creation", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const owned = opportunity({ id: "o_race", status: "approved" });
    await store.write("opportunities", owned.id, owned);
    const opportunities = new OpportunityService({ store, now: () => now });
    const service = new ProjectRsiService({ store, goals, analysis: {} as never, opportunities, policy });
    let enter = () => {};
    let release = () => {};
    const creating = new Promise<void>(resolve => { enter = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const original = goals.create.bind(goals);
    vi.spyOn(goals, "create").mockImplementationOnce(async (...args) => {
      enter();
      await proceed;
      return original(...args);
    });
    const handoff = service.executeOpportunity(owned);
    await creating;
    const rejecting = expect(opportunities.transition(owned.id, { type: "reject", reason: "Stop" }, "paseo-client")).rejects.toThrow(/Manage the decision on Goal/);
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const created = await handoff;
    await rejecting;
    expect(await goals.list()).toEqual([expect.objectContaining({ id: created.id, status: "approved" })]);
    expect(await opportunities.get(owned.id)).toMatchObject({ status: "executing", goalId: created.id });
  });

  it.each(["fresh", "stale", "legacy"])("settles a reserved Goal on the first scan after interrupted handoff (%s)", async mode => {
    const goals = new GoalService({ store, clock: () => now });
    const owned = opportunity(mode === "legacy"
      ? { id: "o_interrupted", status: "approved", goalId: "gone_legacy_goal" }
      : { id: "o_interrupted", status: "approved", approvedBy: "goal-agent" });
    await store.write("opportunities", owned.id, owned);
    const opportunities = new OpportunityService({ store, now: () => now });
    const analysis = { run: vi.fn().mockResolvedValue(RsiReportSchema.parse({
      schemaVersion: 1, id: "retry-scan", workspaceId: SCOPE_A, trigger: "manual", status: "complete", startedAt: now, finishedAt: now,
    })) };
    const headSha = async () => mode === "fresh" ? owned.baselineSha! : "b".repeat(40);
    const options = { store, goals, analysis: analysis as never, opportunities, policy, headSha, trustedCommands: [["npm", "test"]] };
    if (mode !== "legacy") {
      vi.spyOn(goals, "create").mockRejectedValueOnce(new Error("simulated shutdown"));
      await expect(new ProjectRsiService(options).executeOpportunity(owned)).rejects.toThrow("simulated shutdown");
    }
    const reserved = await opportunities.get(owned.id);
    expect(reserved).toMatchObject({ status: "approved", goalId: expect.any(String) });
    expect(await goals.list()).toEqual([]);

    await new ProjectRsiService(options).scan(workspace({ rsiPolicy: policy }), "manual", []);
    if (mode === "fresh") {
      expect(await goals.list()).toEqual([expect.objectContaining({ id: reserved.goalId, status: "approved", kind: "rsi" })]);
      expect(await opportunities.get(owned.id)).toMatchObject({ status: "executing", goalId: reserved.goalId });
    } else {
      expect(await goals.list()).toEqual([]);
      const released = await opportunities.get(owned.id);
      expect(released.status).toBe("proposed");
      expect(released.goalId).toBeUndefined();
      expect(released.approvedBy).toBeUndefined();
    }
  });

  it("feeds confirmed outcomes to the next scan and updates only owned reports", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const outcome = goal({ id: "goal_failed", status: "failed", blockedReason: "Required smoke check failed" });
    const unrelated = goal({ id: "goal_other", workspaceId: SCOPE_B, status: "merged" });
    await store.write("goals", outcome.id, outcome);
    await store.write("goals", unrelated.id, unrelated);
    const linked = opportunity({ id: "o_failed", status: "approved", goalId: outcome.id });
    await store.write("opportunities", linked.id, linked);
    await store.write("opportunities", "o_other", opportunity({ id: "o_other", workspaceId: SCOPE_B, status: "merged", goalId: unrelated.id }));
    const previous = RsiReportSchema.parse({
      schemaVersion: 1, id: "previous", workspaceId: SCOPE_A, trigger: "weekly", status: "complete",
      dimensions: [{ dimension: "logic", status: "complete", summary: "checked" }],
      opportunityIds: [linked.id], opportunities: [linked], startedAt: now, finishedAt: now,
    });
    await store.write("rsi-reports", previous.id, previous);
    await store.write("rsi-reports", "other", { ...previous, id: "other", workspaceId: SCOPE_B });
    const analysis = { run: vi.fn().mockResolvedValue({ ...previous, id: "next", trigger: "incremental", opportunityIds: [], opportunities: [] }) };
    const service = new ProjectRsiService({ store, goals, analysis: analysis as never, opportunities: new OpportunityService({ store, now: () => now }), policy, headSha: async () => "a".repeat(40), now: () => now });

    await service.scan(workspaceA, "incremental", [outcome, unrelated]);

    expect(analysis.run).toHaveBeenCalledWith(expect.objectContaining({
      since: now, priorCoverage: { logic: now },
      recentOutcomes: [expect.objectContaining({ dimension: "logic", status: "failed", reason: outcome.blockedReason })],
    }));
    expect(await store.read("rsi-reports", "previous")).toMatchObject({ opportunities: [{ status: "invalid", decisionReason: outcome.blockedReason }] });
    expect(await store.read("rsi-reports", "other")).toMatchObject({ opportunities: [{ status: "approved" }] });
  });

  it("repairs a report from the canonical outcome across a concurrent write", async () => {
    const merged = goal({ id: "goal_merged", status: "merged" });
    const previous = opportunity({ id: "o_linked", status: "executing", goalId: merged.id });
    await store.write("goals", merged.id, merged);
    await store.write("opportunities", previous.id, { ...previous, status: "merged" });
    const report = RsiReportSchema.parse({
      schemaVersion: 1, id: "repair", workspaceId: SCOPE_A, trigger: "weekly", status: "complete",
      opportunityIds: [previous.id], opportunities: [previous], startedAt: now, finishedAt: now,
    });
    await store.write("rsi-reports", report.id, report);
    vi.spyOn(store, "compareAndSwap").mockImplementationOnce(async () => {
      await store.write("rsi-reports", report.id, { ...report, unresolvedQuestions: ["Concurrent update"] });
      return false;
    });
    const service = new ProjectRsiService({
      store, goals: new GoalService({ store }), analysis: {} as never,
      opportunities: new OpportunityService({ store }), policy,
    });

    await service.reconcileOutcomes([merged]);

    expect(await store.read("rsi-reports", report.id)).toMatchObject({
      opportunities: [{ status: "merged" }], unresolvedQuestions: ["Concurrent update"],
    });
  });

  it("finalizes a scan without overwriting a concurrent reconciliation", async () => {
    const candidate = opportunity();
    const report = RsiReportSchema.parse({
      schemaVersion: 1, id: "report_concurrent", workspaceId: SCOPE_A, trigger: "weekly", status: "complete",
      opportunities: [candidate], startedAt: now, finishedAt: now,
    });
    const service = new ProjectRsiService({
      store, goals: new GoalService({ store }), analysis: { run: vi.fn().mockResolvedValue(report) } as never,
      opportunities: new OpportunityService({ store }), policy, trustedCommands: [["npm", "test"]], headSha: async () => candidate.baselineSha!,
    });
    const cas = store.compareAndSwap.bind(store);
    let raced = false;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "rsi-reports" && !raced) {
        const final = value as RsiReport;
        const merged = { ...final.opportunities[0], status: "merged" as const };
        raced = true;
        await store.write("opportunities", merged.id, merged);
        await store.write("rsi-reports", id, { ...final, opportunities: [merged], unresolvedQuestions: ["Preserved note"] });
      }
      return cas(collection, id, matches, value);
    });

    expect(await service.scan(workspaceA, "weekly", [])).toMatchObject({
      status: "complete", opportunities: [{ status: "merged" }], unresolvedQuestions: ["Preserved note"],
    });
  });

  /**
   * The handoff can be interrupted between the link and the confirmation. The Goal is then
   * stranded in `clarifying` and would wait forever: a retry has to continue the handoff
   * instead of returning the stranded Goal.
   */
  it("continues the handoff of a linked Goal that is still clarifying", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const stranded = await goals.create({ workspaceId: SCOPE_A, rawInput: "Fix export", source: { kind: "manual" } }, "goal-agent");
    const linked = opportunity({ id: "o_stranded", status: "approved", goalId: stranded.id });
    await store.write("opportunities", linked.id, linked);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });

    const result = await service.executeOpportunity(linked);

    expect(result.id).toBe(stranded.id);
    expect(result.status).toBe("approved");
    expect(result.kind).toBe("rsi");
    expect(await store.read("opportunities", linked.id)).toMatchObject({ status: "executing", goalId: stranded.id });
    // The Goal was continued, not replaced: no second Goal was created for the opportunity.
    expect(await store.list("goals")).toHaveLength(1);
  });

  it("does not confirm a linked Goal that already left the handoff", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const running = goal({ id: "goal_running", status: "running" });
    await store.write("goals", running.id, running);
    const linked = opportunity({ id: "o_running", status: "executing", goalId: running.id });
    await store.write("opportunities", linked.id, linked);
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn() } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [], headSha: async () => "a".repeat(40), now: () => now });

    const result = await service.executeOpportunity(linked);

    expect(result.status).toBe("running");
    expect(await store.read("opportunities", linked.id)).toMatchObject({ status: "executing" });
    expect(await store.list("goals")).toHaveLength(1);
  });
});
