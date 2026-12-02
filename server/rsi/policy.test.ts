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
  evidence: [{ kind: "test", ref: "test", summary: "reproduced" }], acceptance: [{ id: "ac1", description: "regression passes", kind: "objective_gate", command: ["npm", "test"] }, { id: "red1", description: "old behavior fails", kind: "red", command: ["npm", "test"] }],
  paths: ["src/export.ts"], risk: "low", confidence: 0.9, value: 0.8, urgency: 0.5, effort: 0.3, goalAlignment: 0.9,
  evidenceAt: "2026-12-01T00:00:00.000Z", fingerprint: "x", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
});
const input = { workspace, opportunity, policy, headSha: "a".repeat(40), budgetRemaining: true, trustedCommands: [["npm", "test"]] };

describe("auto execution policy", () => {
  it("does not auto-implement a feature opportunity", () => {
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, type: "feature" } })).toMatchObject({ allowed: false, requiresHuman: true });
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
  it("blocks propose mode and medium-risk opportunities", () => {
    expect(evaluateAutoExecution({ ...input, workspace: { ...workspace, automationMode: "propose" } }).allowed).toBe(false);
    expect(evaluateAutoExecution({ ...input, opportunity: { ...opportunity, risk: "medium" } }).allowed).toBe(false);
  });
  it("blocks untrusted acceptance commands", () => {
    expect(evaluateAutoExecution({ ...input, trustedCommands: [] }).allowed).toBe(false);
  });
  it("allows a low-risk verified logic fix inside the boundary", () => {
    expect(evaluateAutoExecution(input).allowed).toBe(true);
  });
});
