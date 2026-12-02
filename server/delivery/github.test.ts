import { describe, expect, it, vi } from "vitest";
import { GitHubDelivery, GitDelivery } from "./index";
import { evaluateMerge } from "../security/policy";
import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import { GoalRecordSchema, WorkflowRunSchema } from "../../shared/model";
import { ProjectConfigSchema, type ProjectConfig, projectScope } from "../../shared/project";

const goal: GoalRecord = GoalRecordSchema.parse({ schemaVersion: 1, id: "g1", projectId: "p1", kind: "product", status: "approved", rawInput: "x", specRevision: 1, specHash: "a".repeat(64), acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt: "2026-12-01T00:00:00.000Z", humanStopped: false });
const workspace: ProjectConfig = ProjectConfigSchema.parse({ schemaVersion: 3, scope: projectScope("wks_1"), projectId: "paseo_1", repoPath: "/tmp/repo", baseBranch: "main", automationMode: "auto-low-risk", boundAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T00:00:00.000Z" });
const run: WorkflowRun = WorkflowRunSchema.parse({ schemaVersion: 1, id: "r1", goalId: "g1", attempt: 1, status: "running", baseSha: "a".repeat(40), headSha: "b".repeat(40), worktreePath: "/tmp/repo", agentIds: [], startedAt: "2026-12-01T00:00:00.000Z", currentStep: "verify" });
const passed: EvidenceRecord = { schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "review", label: "review", status: "passed", required: true, observedSha: run.headSha!, createdAt: "2026-12-01T00:00:00.000Z", summary: "PASS" };

describe("delivery", () => {
  it("rejects forbidden diff paths before committing", async () => {
    const git = new GitDelivery({ cwd: "/tmp/repo", command: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "src/ok.ts\n.env\n", stderr: "", timedOut: false, durationMs: 1 }) });
    await expect(git.prepareBranch({ goal: { ...goal, boundaries: { allowPaths: [], forbidPaths: [".env"] } }, run, changedPaths: ["src/ok.ts", ".env"], message: "test" })).rejects.toThrow(/forbidden|boundary/i);
  });
  it("refuses stale head merges", async () => {
    const github = new GitHubDelivery({ command: vi.fn() });
    await expect(github.merge({ workspace, prNumber: 1, reviewedSha: "a".repeat(40), remoteHeadSha: "b".repeat(40), mergeMethod: "squash" })).rejects.toThrow(/head changed/i);
  });
  it("passes the reviewed SHA to gh", async () => {
    const command = vi.fn().mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }).mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: "c".repeat(40) }, mergedAt: "2026-12-01T00:00:00.000Z" }), stderr: "", timedOut: false, durationMs: 1 });
    await new GitHubDelivery({ command }).merge({ workspace, prNumber: 42, reviewedSha: "a".repeat(40), remoteHeadSha: "a".repeat(40), mergeMethod: "squash" });
    expect(command.mock.calls[0][0]).toEqual(["pr", "merge", "42", "--repo", "/tmp/repo", "--match-head-commit", "a".repeat(40), "--squash"]);
  });
  it("creates PRs against the Workspace base branch", async () => {
    const command = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "https://example.test/pull/7\n", stderr: "", timedOut: false, durationMs: 1 });
    const base = ProjectConfigSchema.parse({ ...workspace, baseBranch: "develop" });
    await new GitHubDelivery({ command }).createPr({ workspace: base, goal, run, evidence: [passed], branch: "goal/g1", headSha: run.headSha! });
    expect(command.mock.calls[0][0]).toContain("--base");
    expect(command.mock.calls[0][0]).toEqual(["pr", "create", "--repo", "/tmp/repo", "--base", "develop", "--head", "goal/g1", "--title", goal.spec?.title ?? goal.id, "--body", expect.any(String)]);
  });
});

describe("merge policy", () => {
  const input = { workspace, goal, changedPaths: ["src/export.ts"], evidence: [passed], reviewedSha: run.headSha!, remoteHeadSha: run.headSha!, vetoWindowEnded: true, humanStopped: false };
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
