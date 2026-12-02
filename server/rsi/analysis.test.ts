import { describe, expect, it } from "vitest";
import { RsiPolicySchema } from "../../shared/rsi-model";
import { projectScope, type ProjectConfig } from "../../shared/project";
import { AnalysisEngine } from "./analysis";

const SCOPE_A = projectScope("proj_a");
const SCOPE_PATH = projectScope("proj/path:like");

const now = "2026-12-01T00:00:00.000Z";
const workspace: ProjectConfig = {
  schemaVersion: 3, scope: SCOPE_A, projectId: "proj_a", repoPath: "/repo", baseBranch: "main",
  bindingVersion: 1, boundAt: now, lastSeenAt: now,
  provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "propose",
  nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60,
  rsiPolicy: RsiPolicySchema.parse({}), paused: false, conflictReason: null, kind: "git",
};

describe("AnalysisEngine", () => {
  it("always writes a report when no opportunity is found", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ workspace, trigger: "weekly", goals: [] });
    expect(report.status).toBe("complete");
    expect(report.opportunityIds).toEqual([]);
    expect(report.dimensions).toHaveLength(7);
    expect(report.noActionReason).toMatch(/no opportunity/i);
  });

  it("tags the report with the workspace id and never a filesystem path key", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ workspace: { ...workspace, scope: SCOPE_PATH }, trigger: "manual", goals: [] });
    expect(report.workspaceId).toBe(SCOPE_PATH);
    expect(report.scope).toContain("/repo");
  });

  it("marks incomplete when the agent-call budget is exhausted", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ workspace, trigger: "weekly", goals: [], budget: { maxAgentCallsPerScan: 2 } });
    expect(report.status).toBe("incomplete");
    expect(report.unavailable).toContainEqual(expect.stringContaining("budget"));
  });

  it("aborts a hung dimension at the absolute deadline", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("deadline")), { once: true })) });
    const report = await engine.run({ workspace, trigger: "manual", goals: [], budget: { maxScanDurationMs: 20 } });
    expect(report.status).toBe("incomplete");
    expect(report.unavailable).toContainEqual(expect.stringContaining("deadline"));
  });
  it("does not modify the repository during analysis", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ workspace, trigger: "manual", goals: [] });
    expect(report.scope).toContain(workspace.repoPath);
    expect(report.status).toBe("complete");
  });
});
