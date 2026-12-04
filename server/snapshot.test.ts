import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSnapshot } from "./snapshot";
import { ProjectSummarySchema, projectScope } from "../shared/project";
import { recoveryActions } from "../shared/goal-recovery";
import { goalSnapshotRpc } from "../shared/snapshot";

const SCOPE_A = projectScope("proj_a");
const SCOPE_B = projectScope("proj_b");

/** Fixture with one goal per Workspace plus goalless/global records the scoped read must not leak. */
async function dualReadState(): Promise<{ root: string; globalRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), "snapshot-dual-"));
  const globalRoot = await mkdtemp(join(tmpdir(), "snapshot-dual-global-"));
  await mkdir(join(root, "goals"));
  await mkdir(join(root, "runs"));
  await mkdir(join(root, "evidence"));
  await mkdir(join(root, "events"));
  await mkdir(join(root, "rsi-reports"));
  await mkdir(join(root, "rsi-cycles"));
  await mkdir(join(root, "rsi"));
  await mkdir(join(root, "memories"));
  await mkdir(join(root, "proposals"));
  await mkdir(join(root, "approvals"));
  await mkdir(join(root, "goal-runs", "run_a"), { recursive: true });
  await mkdir(join(root, "goal-runs", "run_b"), { recursive: true });
  await mkdir(join(globalRoot, "memories"));

  await writeFile(join(root, "goals", "g_a.json"), JSON.stringify({ id: "g_a", status: "merged", workspaceId: SCOPE_A, mergedSha: "abc123", rawInput: "Alpha goal", provider: "custom/model/4", archivedAt: "2026-12-03T00:00:00.000Z", resumeStatus: "merging" }));
  await writeFile(join(root, "goals", "g_b.json"), JSON.stringify({ id: "g_b", status: "running", workspaceId: SCOPE_B, rawInput: "Beta goal" }));

  await writeFile(join(root, "runs", "r_a.json"), JSON.stringify({ id: "r_a", goalId: "g_a", attempt: 1, status: "failed", currentStep: "verify", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z", stopReason: "verification failed", headSha: "a".repeat(40), baseSha: "b".repeat(40), worktreePath: "/repo/.worktrees/r_a", verificationEvidenceIds: ["e_a"] }));
  await writeFile(join(root, "runs", "r_b.json"), JSON.stringify({ id: "r_b", goalId: "g_b", attempt: 1, status: "verification-failed", currentStep: "verify", startedAt: "2026-12-01T00:00:00.000Z" }));

  await writeFile(join(root, "evidence", "e_a.json"), JSON.stringify({ id: "e_a", goalId: "g_a", runId: "r_a", kind: "review", label: "tests", status: "not_run", summary: "not run" }));
  await writeFile(join(root, "evidence", "e_b.json"), JSON.stringify({ id: "e_b", goalId: "g_b", runId: "r_b", kind: "review", label: "tests", status: "not_run", summary: "not run" }));

  await writeFile(join(root, "events", "ev_a.json"), JSON.stringify({ id: "ev_a", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "goal.create", goalId: "g_a", result: "ok", details: {} }));
  await writeFile(join(root, "events", "ev_b.json"), JSON.stringify({ id: "ev_b", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "goal.create", goalId: "g_b", result: "ok", details: {} }));
  await writeFile(join(root, "events", "ev_x.json"), JSON.stringify({ id: "ev_x", at: "2026-12-01T00:00:00.000Z", actor: "system", action: "rsi.scan-now", result: "ok", details: {} }));
  // Goalless Workspace-owned audit events: the RSI RPCs record the owner in `details.workspaceId`,
  // and a decision event also carries a `goalId` whose Goal belongs to a different Workspace —
  // the recorded owner must win over the Goal fallback (matching `NightlyRunner.eventOwner`).
  await writeFile(join(root, "events", "ev_rsi_a.json"), JSON.stringify({ id: "ev_rsi_a", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "rsi.scan-now", result: "ok", details: { workspaceId: SCOPE_A, trigger: "manual" } }));
  await writeFile(join(root, "events", "ev_rsi_b.json"), JSON.stringify({ id: "ev_rsi_b", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "rsi.memory.purge", result: "purged", details: { workspaceId: SCOPE_B, memoryId: "mem_b" } }));
  await writeFile(join(root, "events", "ev_legacy_a.json"), JSON.stringify({ id: "ev_legacy_a", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "rsi.skill.decision", result: "approve", details: { projectId: SCOPE_A, skillId: "s1" } }));
  await writeFile(join(root, "events", "ev_override.json"), JSON.stringify({ id: "ev_override", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "rsi.opportunity.decision", result: "approve", goalId: "g_b", details: { workspaceId: SCOPE_A, opportunityId: "o1" } }));

  await writeFile(join(root, "rsi-reports", "rep_a.json"), JSON.stringify({ id: "rep_a", projectId: "project_1", trigger: "manual", status: "complete", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:10:00.000Z", workspaceId: SCOPE_A }));
  await writeFile(join(root, "rsi-reports", "rep_b.json"), JSON.stringify({ id: "rep_b", projectId: "project_1", trigger: "manual", status: "complete", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:10:00.000Z", workspaceId: SCOPE_B }));

  await writeFile(join(root, "rsi-cycles", "cyc_a.json"), JSON.stringify({ workspaceId: SCOPE_A, projectId: "project_1", running: false, failures: 0, nextScanAt: "2026-12-01T03:00:00.000Z", lastStatus: "complete" }));
  await writeFile(join(root, "rsi", "p1.json"), JSON.stringify({ projectId: "project_1", lastMergedAt: "2026-11-30T00:00:00.000Z", nextScanAt: "2026-12-01T02:00:00.000Z" }));

  await writeFile(join(root, "memories", "mem_a.json"), JSON.stringify({ id: "mem_a", scope: "project", projectId: "project_1", rule: "Prefer small diffs", reason: "Large diffs stall review", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", workspaceId: SCOPE_A }));
  await writeFile(join(root, "memories", "mem_b.json"), JSON.stringify({ id: "mem_b", scope: "project", projectId: "project_1", rule: "Pin versions", reason: "Floating versions break builds", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", workspaceId: SCOPE_B }));
  await writeFile(join(globalRoot, "memories", "gmem.json"), JSON.stringify({ id: "gmem_1", scope: "global", rule: "Global rule", reason: "Applies everywhere", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }));

  await writeFile(join(root, "proposals", "prop_1.json"), JSON.stringify({ id: "prop_1", status: "pending-approval", proposal: { title: "Tighten gates", risk: "medium", evidenceKind: "diff", evidence: ["e_a"] } }));
  await writeFile(join(root, "approvals", "ap_1.json"), JSON.stringify({ id: "ap_1" }));

  await writeFile(join(root, "goal-runs", "run_a", "evidence.json"), JSON.stringify({ goalId: "g_a", gates: [{ name: "tests", exitCode: 0, passed: true }], rounds: [], verdict: { gatesPassed: true, allRoundsPass: true, stoppedBecause: null } }));
  await writeFile(join(root, "goal-runs", "run_b", "evidence.json"), JSON.stringify({ goalId: "g_b", gates: [], rounds: [], verdict: { gatesPassed: false, allRoundsPass: false, stoppedBecause: "failed" } }));

  return { root, globalRoot };
}

describe("workspace-scoped snapshot", () => {
  it("returns only records for the requested workspace", async () => {
    const { root } = await dualReadState();
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.goals).toHaveLength(1);
    expect(snapshot.goals[0]?.provider).toBe("custom/model/4");
    expect(snapshot.goals[0]).toMatchObject({ archivedAt: "2026-12-03T00:00:00.000Z", deletedAt: null, resumeStatus: "merging" });
    const goals = snapshot.goals.every((goal) => goal.workspaceId === SCOPE_A);
    expect(goals).toBe(true);
    expect(snapshot.rsiReports).toHaveLength(1);
    const reports = snapshot.rsiReports.every((report) => report.workspaceId === SCOPE_A);
    expect(reports).toBe(true);
  });

  /**
   * Phase 4: the dual-read window is closed. Every read is scoped, so another Workspace's Goals
   * are never visible and there is no unscoped mode that could return all of them.
   */
  it("never returns another workspace's goals", async () => {
    const { root } = await dualReadState();
    expect(readSnapshot({ stateDir: root, workspaceId: SCOPE_A }).goals.map((goal) => goal.id)).toEqual(["g_a"]);
    expect(readSnapshot({ stateDir: root, workspaceId: SCOPE_B }).goals.map((goal) => goal.id)).toEqual(["g_b"]);
  });

  it("no longer echoes a legacy projectId", async () => {
    const { root } = await dualReadState();
    expect(readSnapshot({ stateDir: root, workspaceId: SCOPE_A })).not.toHaveProperty("projectId");
  });

  it("joins executions, evidence, events, and runs to the scoped goals only", async () => {
    const { root } = await dualReadState();
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.executions.map((run) => run.id)).toEqual(["r_a"]);
    expect(snapshot.executions[0]).toMatchObject({ finishedAt: "2026-12-03T00:05:00.000Z", stopReason: "verification failed" });
    expect(snapshot.executions[0]?.recoveryDeliveryAvailable).toBe(false);
    expect(snapshot.evidence.map((item) => item.id)).toEqual(["e_a"]);
    expect(snapshot.runs.map((run) => run.goalId)).toEqual(["g_a"]);
    const other = readSnapshot({ stateDir: root, workspaceId: SCOPE_B });
    expect(other.executions.map((run) => run.id)).toEqual(["r_b"]);
    expect(other.evidence.map((item) => item.id)).toEqual(["e_b"]);
    expect(other.runs.map((run) => run.goalId)).toEqual(["g_b"]);
  });

  it("preserves execution specHash through snapshot RPC parsing for recovery decisions", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-recovery-rpc-"));
    await mkdir(join(root, "goals"));
    await mkdir(join(root, "runs"));
    await mkdir(join(root, "evidence"));
    const specHash = "confirmed-spec-hash";
    await writeFile(join(root, "goals", "g_a.json"), JSON.stringify({
      id: "g_a", status: "failed", workspaceId: SCOPE_A, rawInput: "Alpha goal", specHash,
    }));
    await writeFile(join(root, "runs", "r_a.json"), JSON.stringify({
      id: "r_a", goalId: "g_a", attempt: 1, status: "failed", currentStep: "implement",
      startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z",
      headSha: "a".repeat(40), specHash,
    }));

    const parsed = goalSnapshotRpc.output.parse(readSnapshot({ stateDir: root, workspaceId: SCOPE_A }));
    const goal = parsed.goals.find((item) => item.id === "g_a")!;
    const execution = parsed.executions.find((item) => item.id === "r_a")!;

    expect(execution.specHash).toBe(specHash);
    expect(recoveryActions(goal, execution)).toContainEqual(expect.objectContaining({
      action: "retry-implementation",
      available: true,
    }));
  });

  it.each([
    "pending-push", "unknown-push", "pending-pr", "repeated-push", "changed-ancestor", "wrong-branch",
  ] as const)("projects delivery retry availability for %s", async scenario => {
    const { root } = await dualReadState();
    await mkdir(join(root, "effects"));
    const chained = scenario === "repeated-push" || scenario === "changed-ancestor";
    const evidenceRunId = chained ? "r_reviewed" : "r_a";
    await writeFile(join(root, "goals", "g_a.json"), JSON.stringify({
      id: "g_a", status: "failed", workspaceId: SCOPE_A, rawInput: "Alpha goal", specHash: "spec_recovery",
      spec: {
        acceptanceCriteria: [{
          id: "ac1", description: "Tests pass", kind: "objective_gate", command: ["npm", "test"],
          expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true,
        }],
      },
    }));
    const latestRun = {
      id: "r_a", goalId: "g_a", attempt: chained ? 3 : 1,
      status: "failed", currentStep: scenario === "pending-pr" ? "review" : "push",
      ...(chained ? { recoveryAction: "retry-delivery", retryOfRunId: "r_previous" } : {}),
      specHash: "spec_recovery", ownerWorkspaceId: SCOPE_A, workspaceId: "execution_a",
      startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z",
      stopReason: "verification failed", headSha: "a".repeat(40), baseSha: "b".repeat(40),
      worktreePath: "/repo/.worktrees/r_a", verificationEvidenceIds: ["e_a", "e_review", "e_optional", "e_test"],
    };
    await writeFile(join(root, "runs", "r_a.json"), JSON.stringify(latestRun));
    if (chained) {
      await writeFile(join(root, "runs", "r_previous.json"), JSON.stringify({
        ...latestRun, id: "r_previous", attempt: 2, retryOfRunId: evidenceRunId,
        baseSha: scenario === "changed-ancestor" ? "c".repeat(40) : latestRun.baseSha,
      }));
      await writeFile(join(root, "runs", `${evidenceRunId}.json`), JSON.stringify({
        ...latestRun, id: evidenceRunId, attempt: 1, recoveryAction: undefined, retryOfRunId: undefined,
      }));
    }
    await writeFile(join(root, "evidence", "e_a.json"), JSON.stringify({
      id: "e_a", goalId: "g_a", runId: evidenceRunId, kind: "review", label: "tests",
      status: "passed", summary: "passed", observedSha: "a".repeat(40),
    }));
    await writeFile(join(root, "evidence", "e_review.json"), JSON.stringify({
      id: "e_review", goalId: "g_a", runId: evidenceRunId, kind: "review", label: "Independent review",
      status: "passed", summary: "review passed", observedSha: "a".repeat(40),
    }));
    await writeFile(join(root, "evidence", "e_optional.json"), JSON.stringify({
      id: "e_optional", goalId: "g_a", runId: evidenceRunId, kind: "command", label: "optional",
      status: "not_run", required: false, summary: "optional check unavailable",
    }));
    await writeFile(join(root, "evidence", "e_test.json"), JSON.stringify({
      id: "e_test", goalId: "g_a", runId: evidenceRunId, kind: "command", criterionId: "ac1",
      label: "Tests", status: "passed", required: true, observedSha: "a".repeat(40), summary: "passed",
    }));
    await writeFile(join(root, "effects", "push.json"), JSON.stringify({
      id: "g_a-push", goalId: "g_a", kind: "push",
      status: scenario === "pending-pr" ? "confirmed" : scenario === "unknown-push" ? "unknown" : "pending",
      branch: scenario === "wrong-branch" ? "goal/other" : "goal/g_a", sha: "a".repeat(40),
    }));
    if (scenario === "pending-pr") {
      await writeFile(join(root, "effects", "pr.json"), JSON.stringify({
        id: "g_a-pr", goalId: "g_a", kind: "pr", status: "pending", sha: "a".repeat(40),
      }));
    }
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    const latest = snapshot.executions.find(run => run.id === latestRun.id);
    const available = scenario !== "changed-ancestor" && scenario !== "wrong-branch";
    expect(latest?.recoveryDeliveryAvailable).toBe(available);
    expect(recoveryActions(snapshot.goals[0]!, latest)).toContainEqual(expect.objectContaining({
      action: "retry-delivery", available,
    }));
  });

  it("does not expose delivery retry when required acceptance evidence is absent", async () => {
    const { root } = await dualReadState();
    await mkdir(join(root, "effects"));
    await writeFile(join(root, "goals", "g_a.json"), JSON.stringify({
      id: "g_a", status: "failed", workspaceId: SCOPE_A, rawInput: "Alpha goal",
      spec: {
        acceptanceCriteria: [{
          id: "ac1", description: "Tests pass", kind: "objective_gate", command: ["npm", "test"],
          expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true,
        }],
      },
    }));
    await writeFile(join(root, "runs", "r_a.json"), JSON.stringify({
      id: "r_a", goalId: "g_a", attempt: 1, status: "failed", currentStep: "pr-open",
      startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z",
      headSha: "a".repeat(40), baseSha: "b".repeat(40), worktreePath: "/repo/.worktrees/r_a",
      verificationEvidenceIds: ["e_review"],
    }));
    await writeFile(join(root, "evidence", "e_review.json"), JSON.stringify({
      id: "e_review", goalId: "g_a", runId: "r_a", kind: "review", label: "Independent review",
      status: "passed", summary: "review passed", observedSha: "a".repeat(40),
    }));
    await writeFile(join(root, "effects", "push.json"), JSON.stringify({
      id: "g_a-push", goalId: "g_a", kind: "push", status: "confirmed", sha: "a".repeat(40),
    }));

    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.executions[0]?.recoveryDeliveryAvailable).toBe(false);
  });

  it("does not offer delivery retry from verification even when a push is confirmed", async () => {
    const { root } = await dualReadState();
    await mkdir(join(root, "effects"));
    await writeFile(join(root, "runs", "r_a.json"), JSON.stringify({
      id: "r_a", goalId: "g_a", attempt: 1, status: "failed", currentStep: "verify",
      startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z",
      headSha: "a".repeat(40), baseSha: "b".repeat(40), worktreePath: "/repo/.worktrees/r_a",
      verificationEvidenceIds: ["e_review"],
    }));
    await writeFile(join(root, "evidence", "e_review.json"), JSON.stringify({
      id: "e_review", goalId: "g_a", runId: "r_a", kind: "review", label: "Independent review",
      status: "passed", summary: "review passed", observedSha: "a".repeat(40),
    }));
    await writeFile(join(root, "effects", "push.json"), JSON.stringify({
      id: "g_a-push", goalId: "g_a", kind: "push", status: "confirmed", sha: "a".repeat(40),
    }));

    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.executions[0]?.recoveryDeliveryAvailable).toBe(false);
  });

  it("keeps goalless Workspace-owned events in the scoped read", async () => {
    const { root } = await dualReadState();
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    // The Goal-owned event plus every event whose `details.workspaceId` records wks_a as the owner,
    // including the decision whose recorded owner overrides its cross-Workspace `goalId`. A legacy
    // `details.projectId` is migration-only data and must not claim a colliding Workspace.
    expect(snapshot.events.map((event) => event.id).sort()).toEqual(["ev_a", "ev_override", "ev_rsi_a"]);

    const other = readSnapshot({ stateDir: root, workspaceId: SCOPE_B });
    expect(other.events.map((event) => event.id).sort()).toEqual(["ev_b", "ev_rsi_b"]);
  });

  it("never attributes ownerless legacy goals, events, or RSI cycles through a colliding projectId", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-collision-"));
    await mkdir(join(root, "goals"));
    await mkdir(join(root, "events"));
    await mkdir(join(root, "rsi-cycles"));
    await writeFile(join(root, "goals", "legacy.json"), JSON.stringify({ id: "legacy", projectId: SCOPE_A, status: "running", rawInput: "Legacy" }));
    await writeFile(join(root, "events", "goal-event.json"), JSON.stringify({ id: "goal-event", at: "2026-12-01T00:00:00.000Z", actor: "system", action: "goal.create", goalId: "legacy", result: "ok", details: {} }));
    await writeFile(join(root, "events", "project-event.json"), JSON.stringify({ id: "project-event", at: "2026-12-01T00:00:00.000Z", actor: "system", action: "rsi.scan-now", result: "ok", details: { projectId: SCOPE_A } }));
    await writeFile(join(root, "rsi-cycles", "legacy-cycle.json"), JSON.stringify({ projectId: SCOPE_A, nextScanAt: "2026-12-01T03:00:00.000Z", lastStatus: "complete" }));
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.goals).toEqual([]);
    expect(snapshot.events).toEqual([]);
    expect(snapshot.rsiState).toEqual({ nextScanAt: null, lastStatus: null, lastMergedAt: null });
  });

  it("keeps owner-less legacy proposals and approvals out of every workspace read", async () => {
    const { root } = await dualReadState();
    for (const workspaceId of [SCOPE_A, SCOPE_B]) {
      const snapshot = readSnapshot({ stateDir: root, workspaceId });
      expect(snapshot.proposals).toEqual([]);
      expect(snapshot.approvals).toEqual([]);
    }
  });

  it("reads workspace RSI state from rsi-cycles and never from the legacy rsi collection", async () => {
    const { root } = await dualReadState();
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.rsiState.nextScanAt).toBe("2026-12-01T03:00:00.000Z");
    expect(snapshot.rsiState.lastStatus).toBe("complete");
    // wks_b has no cycle record; the legacy `rsi` collection must not speak for it.
    expect(readSnapshot({ stateDir: root, workspaceId: SCOPE_B }).rsiState).toEqual({ nextScanAt: null, lastStatus: null, lastMergedAt: null });
  });

  it("scopes project memories but never global memories", async () => {
    const { root, globalRoot } = await dualReadState();
    const snapshot = readSnapshot({ stateDir: root, globalMemoryDir: globalRoot, workspaceId: SCOPE_A });
    expect(snapshot.projectMemories.map((memory) => memory.id)).toEqual(["mem_a"]);
    expect(snapshot.globalMemories.map((memory) => memory.id)).toEqual(["gmem_1"]);
  });

  it("echoes the workspace summary and computes metrics from the filtered records", async () => {
    const { root } = await dualReadState();
    const project = ProjectSummarySchema.parse({ scope: SCOPE_A, projectId: "proj_a", title: "Alpha", directory: "/alpha", branch: "main", kind: "git", status: "active", configured: true, paused: false, available: true, unavailableReason: null });
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A, project });
    expect(snapshot.project?.projectId).toBe("proj_a");
    expect(snapshot.metrics.builds).toBe(1);
    expect(snapshot.metrics.merges).toBe(1);
    expect(snapshot.metrics.failedRuns).toBe(1);
    expect(snapshot.metrics.notRunChecks).toBe(1);
    const other = readSnapshot({ stateDir: root, workspaceId: SCOPE_B });
    expect(other.metrics.builds).toBe(1);
    expect(other.metrics.merges).toBe(0);
    expect(other.metrics.failedRuns).toBe(1);
    expect(other.metrics.notRunChecks).toBe(1);
  });
});

describe("extended snapshot", () => {
  it("keeps not_run evidence and metrics without inventing cost", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-"));
    await mkdir(join(root, "goals"));
    await mkdir(join(root, "evidence"));
    await writeFile(join(root, "goals", "g1.json"), JSON.stringify({ id: "g1", status: "running", workspaceId: SCOPE_A, rawInput: "Goal" }));
    await writeFile(join(root, "evidence", "e1.json"), JSON.stringify({ schemaVersion: 1, id: "e1", goalId: "g1", runId: "r1", kind: "review", label: "browser", status: "not_run", required: true, reason: "No browser", createdAt: "2026-12-01T00:00:00.000Z", summary: "browser" }));
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.evidence[0]).toMatchObject({ status: "not_run", reason: "No browser" });
    expect(snapshot.metrics.notRunChecks).toBe(1);
    expect(snapshot.metrics.costUsd).toBeUndefined();
  });
  it("shows persisted RSI cooldown", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-"));
    await mkdir(join(root, "rsi-cycles"));
    await writeFile(join(root, "rsi-cycles", "cyc.json"), JSON.stringify({ workspaceId: SCOPE_A, lastMergedAt: "2026-12-01T00:00:00.000Z", nextScanAt: "2026-12-01T01:00:00.000Z" }));
    expect(readSnapshot({ stateDir: root, workspaceId: SCOPE_A }).rsiState.nextScanAt).toBe("2026-12-01T01:00:00.000Z");
  });
  it("exposes goal contract, clarification, run plan, and audit events", async () => {
    const root = await mkdtemp(join(tmpdir(), "snapshot-"));
    await mkdir(join(root, "goals"));
    await mkdir(join(root, "runs"));
    await mkdir(join(root, "events"));
    await writeFile(join(root, "goals", "g1.json"), JSON.stringify({
      id: "g1", status: "clarifying", workspaceId: SCOPE_A, rawInput: "Add filters", restatement: "Add status filters", assumptions: ["Reuse query state"],
      clarificationMessages: [{ id: "m1", role: "user", text: "Add filters", at: "2026-12-01T00:00:00.000Z", specRevision: 0 }],
      spec: { title: "Filters", problem: "Hard to find goals", desiredOutcome: "Filter by status", acceptanceCriteria: [] },
    }));
    await writeFile(join(root, "runs", "r1.json"), JSON.stringify({
      id: "r1", goalId: "g1", attempt: 1, status: "running", currentStep: "implement", startedAt: "2026-12-01T00:00:00.000Z",
      plan: [{ id: "s1", title: "Implement", outcome: "Filters work", dependsOn: [], acceptanceIds: [], stopCondition: "Tests fail" }],
    }));
    await writeFile(join(root, "events", "e1.json"), JSON.stringify({
      id: "e1", at: "2026-12-01T00:00:00.000Z", actor: "paseo-client", action: "goal.create", goalId: "g1", result: "ok", details: {},
    }));
    const snapshot = readSnapshot({ stateDir: root, workspaceId: SCOPE_A });
    expect(snapshot.goals[0]).toMatchObject({ rawInput: "Add filters", restatement: "Add status filters", riskLevel: "low" });
    expect(snapshot.goals[0].clarificationMessages[0]).toMatchObject({ role: "user", text: "Add filters" });
    expect(snapshot.executions[0].plan[0]).toMatchObject({ title: "Implement" });
    expect(snapshot.events[0]).toMatchObject({ action: "goal.create", goalId: "g1" });
  });
});

describe("goal display title", () => {
  async function titleOf(record: Record<string, unknown>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "snapshot-title-"));
    await mkdir(join(root, "goals"));
    await writeFile(join(root, "goals", "g1.json"), JSON.stringify({ id: "g1", status: "clarifying", workspaceId: SCOPE_A, ...record }));
    return readSnapshot({ stateDir: root, workspaceId: SCOPE_A }).goals[0]!.title;
  }

  it("shows the semantic summary of a clarified goal", async () => {
    expect(await titleOf({ summary: "导出 CSV 账本", rawInput: "把账本导出成 CSV" })).toBe("导出 CSV 账本");
  });
  it("caps a long description at the display budget", async () => {
    const title = await titleOf({ rawInput: "把每个月的账本导出成 CSV 并且可以按月下载".repeat(2) });
    expect([...title].length).toBeLessThanOrEqual(35);
    expect(title.endsWith("…")).toBe(true);
  });
  it("uses the pending specification before the goal is confirmed", async () => {
    expect(await titleOf({ pendingSpec: { title: "Pending export" }, restatement: "Restated", rawInput: "Original" })).toBe("Pending export");
  });
  it("falls back to an old record without a summary", async () => {
    expect(await titleOf({ spec: { title: "Legacy title" }, rawInput: "Original" })).toBe("Legacy title");
    expect(await titleOf({ restatement: "Legacy restatement", rawInput: "Original" })).toBe("Legacy restatement");
  });
  it("falls back to a short id when a record carries no text", async () => {
    expect(await titleOf({ id: "g1" })).toBe("g1");
  });
});
