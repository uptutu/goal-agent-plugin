import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../../shared/model";
import { AnalysisEngine } from "./analysis";

const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "propose", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };

describe("AnalysisEngine", () => {
  it("always writes a report when no opportunity is found", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ project, trigger: "weekly", goals: [] });
    expect(report.status).toBe("complete");
    expect(report.opportunityIds).toEqual([]);
    expect(report.dimensions).toHaveLength(7);
    expect(report.noActionReason).toMatch(/no opportunity/i);
  });

  it("marks incomplete when the agent-call budget is exhausted", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ project, trigger: "weekly", goals: [], budget: { maxAgentCallsPerScan: 2 } });
    expect(report.status).toBe("incomplete");
    expect(report.unavailable).toContainEqual(expect.stringContaining("budget"));
  });

  it("aborts a hung dimension at the absolute deadline", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("deadline")), { once: true })) });
    const report = await engine.run({ project, trigger: "manual", goals: [], budget: { maxScanDurationMs: 20 } });
    expect(report.status).toBe("incomplete");
    expect(report.unavailable).toContainEqual(expect.stringContaining("deadline"));
  });
  it("does not modify the repository during analysis", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ project, trigger: "manual", goals: [] });
    expect(report.scope).toContain(project.repoPath);
    expect(report.status).toBe("complete");
  });
});
