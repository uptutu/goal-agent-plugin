import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DomainError } from "../errors";
import { transitionGoal, type GoalEvent } from "./lifecycle";
import { GoalRecordSchema, type GoalRecord, type GoalSpec } from "../../shared/model";

const spec: GoalSpec = {
  title: "Export", problem: "No export", desiredOutcome: "CSV", nonGoals: [], users: [], constraints: [],
  acceptanceCriteria: [{ id: "ac1", description: "tests pass", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
  allowedPaths: ["src/export.ts"], forbiddenPaths: [".env"], requiredEvidence: ["test"], manualApprovalTriggers: [],
};
const base: GoalRecord = GoalRecordSchema.parse({
  schemaVersion: 1, id: "goal_1", projectId: "project_1", kind: "product", status: "awaiting-confirmation",
  rawInput: "Add export", specRevision: 0, acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] },
  riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false,
});

describe("transitionGoal", () => {
  it("requires confirmation before starting", () => {
    expect(() => transitionGoal(base, { type: "start" })).toThrow(DomainError);
  });
  it("confirms, hashes and copies the spec", () => {
    const next = transitionGoal(base, { type: "confirm", spec });
    expect(next.status).toBe("approved");
    expect(next.specRevision).toBe(1);
    expect(next.specHash).toMatch(/^[a-f0-9]{64}$/);
    expect(next.acceptance).toEqual(spec.acceptanceCriteria);
    expect(next.boundaries.allowPaths).toEqual(spec.allowedPaths);
  });
  it("requires distinct criterion IDs before accepting a specification", () => {
    const criteria = [spec.acceptanceCriteria[0], { ...spec.acceptanceCriteria[0], description: "A second requirement" }];
    expect(() => transitionGoal(base, { type: "confirm", spec: { ...spec, acceptanceCriteria: criteria } })).toThrow(/IDs must be unique/);
  });
  it("requires confirmation to revise a confirmed spec", () => {
    const approved = transitionGoal(base, { type: "confirm", spec });
    expect(() => transitionGoal(approved, { type: "confirm", spec })).toThrow(/awaiting-confirmation/i);
  });
  it("does not let paused goals start", () => {
    expect(() => transitionGoal({ ...base, status: "paused" }, { type: "start" })).toThrow(/paused/i);
  });
  it("only merges a merging goal", () => {
    const merging = { ...base, status: "merging" as const };
    expect(transitionGoal(merging, { type: "merge", sha: "a".repeat(40) }).mergedSha).toBe("a".repeat(40));
    expect(() => transitionGoal(base, { type: "merge", sha: "a".repeat(40) })).toThrow(DomainError);
  });
  it("preserves resume state through pause", () => {
    const paused = transitionGoal({ ...base, status: "approved" }, { type: "pause" });
    expect(paused.status).toBe("paused");
    expect(transitionGoal(paused, { type: "resume" }).status).toBe("approved");
  });
  it.each([
    ["blocked", "running"],
    ["failed", "verifying"],
    ["paused", "planning"],
  ] as const)("keeps the original resume stage when stopping %s", (status, resumeStatus) => {
    const stopped = transitionGoal({ ...base, status, resumeStatus }, { type: "cancel" });
    expect(stopped).toMatchObject({ status: "canceled", resumeStatus });
  });
  it.each(["running", "verifying", "reviewing", "pr-open"] as const)("uses the current %s stage instead of stale resumeStatus", (status) => {
    const stopped = transitionGoal({ ...base, status, resumeStatus: "running" }, { type: "cancel" });
    expect(stopped.resumeStatus).toBe(status);
  });
  it.each(["canceled", "rejected"] as const)("keeps repeated stop requests idempotent for %s goals", (status) => {
    const terminal = { ...base, status, resumeStatus: "running" as const };
    expect(transitionGoal(terminal, { type: "cancel" })).toBe(terminal);
    expect(transitionGoal(terminal, { type: "reject" })).toBe(terminal);
  });
  it.each(["merged", "paused", "canceled", "rejected", "failed"] as const)("does not block or fail a terminal/stopped %s goal", (status) => {
    expect(() => transitionGoal({ ...base, status }, { type: "block", reason: "x" })).toThrow(DomainError);
    expect(() => transitionGoal({ ...base, status }, { type: "fail", reason: "x" })).toThrow(DomainError);
  });
  it.each(["pause", "block", "fail", "cancel"] as const)("can stop from any active phase with %s", (type) => {
    expect(() => transitionGoal({ ...base, status: "running" }, { type, reason: "stopped" } as GoalEvent)).not.toThrow();
  });
});
