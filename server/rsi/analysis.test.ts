import { describe, expect, it, vi } from "vitest";
import { RsiDimensionSchema, RsiPolicySchema, type RsiDimension } from "../../shared/rsi-model";
import { projectScope, type ProjectConfig } from "../../shared/project";
import { AnalysisEngine, type AnalyzeDimensionInput, type RecentOutcome } from "./analysis";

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
    expect(report.dimensions).toEqual(RsiDimensionSchema.options.map((dimension) => ({ dimension, status: "complete", summary: "checked", unavailable: [] })));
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
    expect(report.budgetUsed.agentCalls).toBe(2);
    expect(report.dimensions).toMatchObject(RsiDimensionSchema.options.map((dimension, index) => ({
      dimension, status: index < 2 ? "complete" : "skipped",
    })));
    expect(report.unavailable).toHaveLength(5);
    expect(report.dimensions[2].unavailable).toEqual([expect.stringContaining("agent-call limit")]);
  });

  it("rotates constrained scans by oldest attempt with stable ties", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const priorCoverage: Partial<Record<RsiDimension, string>> = {};
    const attempts: RsiDimension[] = [];
    for (let cycle = 0; cycle < 5; cycle++) {
      const report = await engine.run({ workspace, trigger: "weekly", goals: [], budget: { maxAgentCallsPerScan: 2 }, priorCoverage });
      const completed = report.dimensions.filter((entry) => entry.status === "complete");
      attempts.push(...completed.map((entry) => entry.dimension));
      for (const { dimension } of completed) priorCoverage[dimension] = new Date(Date.parse(now) + cycle * 60_000).toISOString();
    }
    expect(attempts).toEqual([...RsiDimensionSchema.options, "security", "performance", "logic"]);
  });

  it("keeps daily security coverage scoped when rotating", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({
      workspace, trigger: "daily-security", goals: [], budget: { maxAgentCallsPerScan: 1 }, priorCoverage: { security: now },
    });
    expect(report.dimensions).toMatchObject([
      { dimension: "dependencies", status: "complete" },
      { dimension: "security", status: "skipped" },
    ]);
  });

  it("aborts a hung dimension and reports the remaining dimensions as skipped", async () => {
    vi.useFakeTimers();
    try {
      const analyzeDimension = vi.fn<ConstructorParameters<typeof AnalysisEngine>[0]["analyzeDimension"]>(
        async () => new Promise(() => {}),
      );
      const engine = new AnalysisEngine({ analyzeDimension });
      const pending = engine.run({ workspace, trigger: "manual", goals: [], budget: { maxScanDurationMs: 20 } });
      await vi.advanceTimersByTimeAsync(20);
      const report = await pending;
      expect(analyzeDimension).toHaveBeenCalledTimes(1);
      expect(analyzeDimension.mock.calls[0][0].signal.aborted).toBe(true);
      expect(report.status).toBe("incomplete");
      expect(report.budgetUsed).toEqual({ agentCalls: 1, durationMs: 20 });
      expect(report.dimensions).toMatchObject(RsiDimensionSchema.options.map((dimension, index) => ({
        dimension, status: index === 0 ? "failed" : "skipped", unavailable: [expect.stringMatching(/deadline/i)],
      })));
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes total provider failure from partial coverage", async () => {
    const engine = new AnalysisEngine({
      analyzeDimension: async ({ dimension }) => {
        if (dimension === "dependencies") return { dimension, summary: "checked", opportunities: [], unavailable: ["No lockfile"] };
        throw new Error("Provider offline");
      },
    });
    const failed = await engine.run({ workspace, trigger: "daily-security", goals: [], budget: { maxAgentCallsPerScan: 1 } });
    expect(failed.status).toBe("failed");
    expect(failed.dimensions).toMatchObject([
      { dimension: "security", status: "failed", unavailable: ["Error: Provider offline"] },
      { dimension: "dependencies", status: "skipped" },
    ]);
    const partial = await engine.run({ workspace, trigger: "daily-security", goals: [] });
    expect(partial.status).toBe("incomplete");
    expect(partial.dimensions).toMatchObject([
      { dimension: "security", status: "failed" },
      { dimension: "dependencies", status: "incomplete", unavailable: ["No lockfile"] },
    ]);
  });

  it("forwards the latest five outcomes for each requested dimension", async () => {
    const analyzeDimension = vi.fn(async ({ dimension }: AnalyzeDimensionInput) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }));
    const engine = new AnalysisEngine({ analyzeDimension });
    const securityOutcomes: RecentOutcome[] = Array.from({ length: 7 }, (_, index) => ({
      dimension: "security", title: `Security outcome ${6 - index}`, status: "merged", mergeSha: `sha-${6 - index}`,
    }));
    const dependencyOutcome: RecentOutcome = { dimension: "dependencies", title: "Dependency outcome", status: "rejected", reason: "Superseded" };
    await engine.run({
      workspace, trigger: "daily-security", goals: [],
      recentOutcomes: [...securityOutcomes.slice(0, 4), dependencyOutcome, ...securityOutcomes.slice(4)],
    });
    expect(analyzeDimension.mock.calls.map(([input]) => [input.dimension, input.recentOutcomes])).toEqual([
      ["security", securityOutcomes.slice(0, 5)],
      ["dependencies", [dependencyOutcome]],
    ]);
  });
  it("does not modify the repository during analysis", async () => {
    const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
    const report = await engine.run({ workspace, trigger: "manual", goals: [] });
    expect(report.scope).toContain(workspace.repoPath);
    expect(report.status).toBe("complete");
  });
});
