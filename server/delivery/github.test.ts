import { describe, expect, it, vi } from "vitest";
import { GitHubDelivery, GitDelivery } from "./index";
import { evaluateMerge } from "../security/policy";
import type { EvidenceRecord, GoalRecord, ProjectConfig, WorkflowRun } from "../../shared/model";
import { GoalRecordSchema, WorkflowRunSchema } from "../../shared/model";

const goal: GoalRecord = GoalRecordSchema.parse({ schemaVersion: 1, id: "g1", projectId: "p1", kind: "product", status: "approved", rawInput: "x", specRevision: 1, specHash: "a".repeat(64), acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false });
const project: ProjectConfig = { id: "p1", repoPath: "/tmp/repo", defaultBranch: "main", provider: "codex/gpt-5.4", verificationProfile: "default", automationMode: "auto-low-risk", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60, mergeMethod: "squash", rsiCooldownMinutes: 60 };
const run: WorkflowRun = WorkflowRunSchema.parse({ schemaVersion: 1, id: "r1", goalId: "g1", attempt: 1, status: "running", baseSha: "a".repeat(40), headSha: "b".repeat(40), worktreePath: "/tmp/repo", agentIds: [], startedAt: "2026-12-01T00:00:00.000Z", currentStep: "verify" });
const passed: EvidenceRecord = { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "review", label: "review", status: "passed", required: true, observedSha: run.headSha!, createdAt: "2026-12-01T00:00:00.000Z", summary: "PASS" };

describe("delivery", () => {
  it("rejects forbidden diff paths before committing", async () => {
    const git = new GitDelivery({ cwd: "/tmp/repo", command: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "src/ok.ts\n.env\n", stderr: "", timedOut: false, durationMs: 1 }) });
    await expect(git.prepareBranch({ goal: { ...goal, boundaries: { allowPaths: [], forbidPaths: [".env"] } }, run, changedPaths: ["src/ok.ts", ".env"], message: "test" })).rejects.toThrow(/forbidden|boundary/i);
  });
  it("refuses stale head merges", async () => {
    const github = new GitHubDelivery({ command: vi.fn() });
    await expect(github.merge({ project, prNumber: 1, reviewedSha: "a".repeat(40), remoteHeadSha: "b".repeat(40), mergeMethod: "squash" })).rejects.toThrow(/head changed/i);
  });
  it("passes the reviewed SHA to gh", async () => {
    const command = vi.fn().mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }).mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: "c".repeat(40) }, mergedAt: "2026-12-01T00:00:00.000Z" }), stderr: "", timedOut: false, durationMs: 1 });
    await new GitHubDelivery({ command }).merge({ project, prNumber: 42, reviewedSha: "a".repeat(40), remoteHeadSha: "a".repeat(40), mergeMethod: "squash" });
    expect(command.mock.calls[0][0]).toEqual(["pr", "merge", "42", "--repo", "/tmp/repo", "--match-head-commit", "a".repeat(40), "--squash"]);
  });
});

describe("merge policy", () => {
  const input = { project, goal, changedPaths: ["src/export.ts"], evidence: [passed], reviewedSha: run.headSha!, remoteHeadSha: run.headSha!, vetoWindowEnded: true, humanStopped: false };
  it("blocks required not_run evidence", () => {
    expect(evaluateMerge({ ...input, evidence: [{ ...passed, status: "not_run" }] })).toMatchObject({ allowed: false });
  });
  it("blocks stale head and auth changes", () => {
    expect(evaluateMerge({ ...input, remoteHeadSha: "c".repeat(40) }).allowed).toBe(false);
    expect(evaluateMerge({ ...input, changedPaths: ["src/auth/login.ts"] })).toMatchObject({ allowed: false, requiresHuman: true });
  });
  it("allows only low-risk after veto", () => {
    expect(evaluateMerge({ ...input, vetoWindowEnded: false }).allowed).toBe(false);
    expect(evaluateMerge(input).allowed).toBe(true);
  });
});
