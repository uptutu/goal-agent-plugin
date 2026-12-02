import { describe, expect, it } from "vitest";
import { RsiOpportunitySchema, RsiPolicySchema, type RsiOpportunity } from "../../shared/rsi-model";
import { projectScope, type ProjectConfig } from "../../shared/project";
import { evaluateAutoExecution } from "./policy";

const now = "2026-12-01T00:00:00.000Z";
const workspace: ProjectConfig = {
  schemaVersion: 3, scope: projectScope("wks_a"), projectId: "proj_a", repoPath: "/repo", baseBranch: "main",
  bindingVersion: 1, boundAt: now, lastSeenAt: now,
  provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk",
  nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60,
  rsiPolicy: RsiPolicySchema.parse({}), paused: false, conflictReason: null, kind: "git",
};
const policy = RsiPolicySchema.parse({ enabled: true, allowedOpportunityTypes: ["logic", "maintenance", "performance"], allowedPaths: ["src/**"], allowLogicFixes: true });
const opportunity = RsiOpportunitySchema.parse({
  schemaVersion: 1, id: "o1", workspaceId: "wks_a", dimension: "logic", type: "logic", title: "Fix boundary", summary: "Empty input fails", status: "triaged",
  evidence: [{ kind: "test", ref: "test", summary: "reproduced" }], acceptance: [
    { id: "ac1", description: "regression passes", kind: "objective_gate", command: ["npm", "test"] },
    { id: "red1", description: "old behavior fails", kind: "red", command: ["npm", "test"], baselineExpectedExitCode: 1, baselineExpectedOutput: "Empty input should return an empty result" },
  ],
  paths: ["src/export.ts"], risk: "low", confidence: 0.9, value: 0.8, urgency: 0.5, effort: 0.3, goalAlignment: 0.9, baselineSha: "a".repeat(40),
  evidenceAt: "2026-12-01T00:00:00.000Z", fingerprint: "x", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
});
const input = { workspace, opportunity, policy, headSha: "a".repeat(40), budgetRemaining: true, trustedCommands: [["npm", "test"]] };

describe("auto execution policy", () => {
  it("does not auto-implement a feature opportunity", () => {
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, type: "feature" }, policy: { ...policy, allowedOpportunityTypes: ["feature"] } }))
      .toMatchObject({ allowed: false, requiresHuman: true, reason: expect.stringMatching(/product approval/i) });
  });
  it("requires a configured pre-authorization policy", () => {
    expect(evaluateAutoExecution({ ...input, policy: { ...policy, enabled: false } }).allowed).toBe(false);
  });
  it("blocks forbidden paths and logic fixes without regression tests", () => {
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, paths: [".env"] } }).allowed).toBe(false);
    expect(evaluateAutoExecution({ ...input, policy: { ...policy, allowLogicFixes: false } }).allowed).toBe(false);
  });
  it("blocks stale and budget-exhausted opportunities", () => {
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, revalidationRequired: true } }).allowed).toBe(false);
    expect(evaluateAutoExecution({ ...input, budgetRemaining: false }).allowed).toBe(false);
  });
  it.each([
    { baselineSha: undefined }, { baselineSha: "" }, { baselineSha: " " }, { baselineSha: "b".repeat(40) },
  ])("fails closed for a missing or mismatched evidence SHA ($baselineSha)", (overrides) => {
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, ...overrides } }))
      .toMatchObject({ allowed: false, reason: expect.stringMatching(/baseline/i) });
  });
  it("fails closed for a missing current SHA", () => {
    expect(evaluateAutoExecution({ ...input, headSha: "" })).toMatchObject({ allowed: false, reason: expect.stringMatching(/baseline/i) });
  });
  it.each([{ paths: [] }, { paths: [""] }, { paths: ["src/export.ts", " "] }])("fails closed for empty path boundaries ($paths)", ({ paths }) => {
    expect(evaluateAutoExecution({ ...input, policy: { ...policy, allowedPaths: ["**"] }, opportunity: { ...opportunity, paths } }))
      .toMatchObject({ allowed: false, reason: expect.stringMatching(/nonempty path/i) });
  });
  it("fails closed until every dependency is completed", () => {
    const dependent = { ...input, opportunity: { ...opportunity, dependencies: ["merged-one", "merged-two"] } };
    expect(evaluateAutoExecution(dependent)).toMatchObject({ allowed: false, reason: expect.stringMatching(/unresolved dependencies/i) });
    expect(evaluateAutoExecution({ ...dependent, completedDependencyIds: new Set(["merged-one"]) }).allowed).toBe(false);
    expect(evaluateAutoExecution({ ...dependent, completedDependencyIds: new Set(["merged-one", "merged-two"]) }).allowed).toBe(true);
  });
  it("does not auto-execute a candidate already linked to a Goal", () => {
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, goalId: "goal_existing" } }))
      .toMatchObject({ allowed: false, reason: expect.stringMatching(/linked/i) });
  });
  it("blocks propose mode and medium-risk opportunities", () => {
    expect(evaluateAutoExecution({ ...input, workspace: { ...workspace, automationMode: "propose" } }).allowed).toBe(false);
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, risk: "medium" }, policy: { ...policy, maxRisk: "medium" } }).allowed).toBe(false);
  });
  it("blocks untrusted acceptance commands", () => {
    expect(evaluateAutoExecution({ ...input, trustedCommands: [] }).allowed).toBe(false);
  });
  it.each(["objective_gate", "red", "break", "real_use"] as const)("requires exact trusted argv for every required %s check", (kind) => {
    const check = { ...opportunity.acceptance[1]!, id: "extra", kind };
    for (const command of [null, [], ["npm"], ["test", "npm"], ["npm", "test", "--extra"]]) {
      expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [...opportunity.acceptance, { ...check, command }] } }))
        .toMatchObject({ allowed: false, reason: expect.stringMatching(/trusted verification/i) });
    }
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [...opportunity.acceptance, check] } }).allowed).toBe(true);
  });
  it("rejects duplicate acceptance IDs even if one criterion is optional", () => {
    const optionalDuplicate = { ...opportunity.acceptance[0]!, kind: "independent_review" as const, required: false };
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [...opportunity.acceptance, optionalDuplicate] } }))
      .toMatchObject({ allowed: false, reason: expect.stringMatching(/distinct.*IDs/i) });
  });
  it("requires a required objective gate even when other checks are trusted", () => {
    const [objective, regression] = opportunity.acceptance;
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [{ ...objective!, required: false }, regression!] } }))
      .toMatchObject({ allowed: false, reason: expect.stringMatching(/required machine-verifiable/i) });
  });
  it("requires a required red or break check for logic fixes under regression policy", () => {
    const [objective, regression] = opportunity.acceptance;
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [objective!, { ...regression!, required: false }] } }))
      .toMatchObject({ allowed: false, reason: expect.stringMatching(/required regression or break/i) });
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [objective!, { ...regression!, kind: "break" }] } }).allowed).toBe(true);
  });
  it("allows a low-risk verified logic fix inside the boundary", () => {
    expect(evaluateAutoExecution(input).allowed).toBe(true);
  });
  it.each([
    { baselineExpectedExitCode: undefined, baselineExpectedOutput: undefined },
    { baselineExpectedExitCode: undefined }, { baselineExpectedExitCode: 0 },
    { baselineExpectedOutput: undefined }, { baselineExpectedOutput: " " }, { expectedExitCode: 1 },
  ])("denies a required Red check with invalid baseline or candidate expectations (%j)", overrides => {
    const [objective, regression] = opportunity.acceptance;
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, acceptance: [objective!, { ...regression!, ...overrides }] } }))
      .toMatchObject({ allowed: false, requiresHuman: true, reason: expect.stringMatching(/nonzero baseline exit code/i) });
  });
});
