import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectConfig } from "../../shared/model";
import { RsiOpportunitySchema, RsiPolicySchema, RsiReportSchema, type RsiOpportunity } from "../../shared/rsi-model";
import { GoalService } from "../goals/service";
import { StateStore } from "../state/store";
import { OpportunityService } from "./opportunities";
import { ProjectRsiService } from "./service";

let store: StateStore;
const now = "2026-12-01T00:00:00.000Z";
const project: ProjectConfig = { id: "p1", repoPath: "/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };
const policy = RsiPolicySchema.parse({ enabled: true, allowedOpportunityTypes: ["logic"], allowedPaths: ["src/**"], allowLogicFixes: true });
function opportunity(overrides: Partial<RsiOpportunity> = {}): RsiOpportunity {
  return RsiOpportunitySchema.parse({
    schemaVersion: 1, id: "o1", projectId: "p1", dimension: "logic", type: "logic", title: "Fix export", summary: "Empty input fails",
    evidence: [{ kind: "test", ref: "test", summary: "reproduced" }], acceptance: [{ id: "ac1", description: "regression passes", kind: "objective_gate", command: ["npm", "test"] }, { id: "red1", description: "old behavior fails", kind: "red", command: ["npm", "test"] }],
    paths: ["src/export.ts"], risk: "low", confidence: 0.9, value: 0.8, urgency: 0.5, effort: 0.3, goalAlignment: 0.9,
    baselineSha: "a".repeat(40), evidenceAt: now, fingerprint: "fp", createdAt: now, updatedAt: now, ...overrides,
  });
}
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-service-"))); });

describe("ProjectRsiService", () => {
  it("persists a report and at most one auto implementation per scan", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const create = vi.spyOn(goals, "create");
    const report = RsiReportSchema.parse({ schemaVersion: 1, id: "report1", projectId: "p1", trigger: "weekly", status: "complete", dimensions: [], opportunityIds: ["o1", "o2"], opportunities: [opportunity(), opportunity({ id: "o2", title: "Fix second", fingerprint: "fp2" })], startedAt: now, finishedAt: now });
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn().mockResolvedValue(report) } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await service.scan(project, "weekly", []);
    expect(await store.list("rsi-reports")).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("persists a failed report when analysis throws", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn().mockRejectedValue(new Error("provider down")) } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await expect(service.scan(project, "manual", [])).rejects.toThrow(/provider down/i);
    expect(await store.list("rsi-reports")).toContainEqual(expect.objectContaining({ status: "failed", unavailable: [expect.stringContaining("provider down")] }));
  });
  it("keeps non-auto opportunities in the backlog", async () => {
    const goals = new GoalService({ store, clock: () => now });
    const report = RsiReportSchema.parse({ schemaVersion: 1, id: "report1", projectId: "p1", trigger: "weekly", status: "complete", dimensions: [], opportunityIds: ["o1"], opportunities: [opportunity({ type: "feature", dimension: "feature" })], startedAt: now, finishedAt: now });
    const service = new ProjectRsiService({ store, goals, analysis: { run: vi.fn().mockResolvedValue(report) } as never, opportunities: new OpportunityService({ store, now: () => now }), policy, trustedCommands: [["npm", "test"]], headSha: async () => "a".repeat(40), now: () => now });
    await service.scan(project, "weekly", []);
    expect(await store.list("opportunities")).toContainEqual(expect.objectContaining({ status: "proposed" }));
  });
});
