import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GoalSpecSchema, WorkflowRunSchema, type EvidenceRecord } from "../../shared/model";
import { ProjectConfigSchema, projectScope } from "../../shared/project";
import { RsiOpportunitySchema, RsiReportSchema } from "../../shared/rsi-model";
import { GitDelivery, GitHubDelivery } from "../delivery";
import { GoalService } from "../goals/service";
import { transitionGoal } from "../goals/lifecycle";
import { OpportunityService } from "../rsi/opportunities";
import { ProjectRsiService } from "../rsi/service";
import { StateStore } from "../state/store";
import { Verifier } from "../verification/verifier";
import { PaseoExecutor } from "./paseo";
import { WorkflowPipeline } from "./pipeline";

it.each(["normal", "verification-restart", "mutating-check", "rsi"])("delivers only the verified worktree commit (%s)", async scenario => {
  const root = await mkdtemp(join(tmpdir(), "goal-delivery-"));
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  const worktree = join(root, "worktree");
  const git = (cwd: string, ...argv: string[]) => execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git(root, "init", "-q", "--bare", remote);
    git(root, "init", "-q", "-b", "main", project);
    git(project, "config", "user.name", "Integration Test");
    git(project, "config", "user.email", "test@example.invalid");
    await writeFile(join(project, "result.txt"), "before");
    git(project, "add", "result.txt");
    git(project, "commit", "-qm", "baseline");
    git(project, "remote", "add", "origin", remote);
    const baseSha = git(project, "rev-parse", "HEAD");
    let instant = Date.parse("2026-12-02T01:00:00Z");
    const now = () => new Date(instant).toISOString();
    const workspace = ProjectConfigSchema.parse({
      schemaVersion: 3, scope: projectScope("integration"), projectId: "integration", repoPath: project, kind: "git",
      baseBranch: "main", automationMode: "auto-low-risk", vetoWindowMinutes: 60, boundAt: now(), lastSeenAt: now(),
      rsiPolicy: { enabled: true, allowedOpportunityTypes: ["maintenance"], allowedPaths: ["result.txt", "new.txt"] },
    });
    const store = new StateStore(join(root, "state"));
    const goals = new GoalService({ store, clock: now });
    const check = "const fs = require('node:fs'); if (fs.readFileSync('result.txt', 'utf8') !== 'after') { console.error('stale result'); process.exit(1); } fs.writeFileSync('evidence.txt', 'checked');";
    const command = [process.execPath, "-e", scenario === "mutating-check" ? `${check} fs.writeFileSync('result.txt', 'changed by check');` : check];
    const spec = GoalSpecSchema.parse({
      title: "Update the result", problem: "The result is stale", desiredOutcome: "Write the new result",
      allowedPaths: ["result.txt", "new.txt"], forbiddenPaths: [], users: [], constraints: [], nonGoals: [],
      manualApprovalTriggers: [], requiredEvidence: [], acceptanceCriteria: [
        { id: "result", description: "Check the result and write proof", kind: scenario === "rsi" ? "objective_gate" : "real_use", command, requiredArtifacts: ["evidence.txt"] },
        ...(scenario === "rsi" ? [{ id: "regression", description: "The stale result fails the check", kind: "red", command, baselineExpectedExitCode: 1, baselineExpectedOutput: "stale result" }] : []),
        { id: "review", description: "Inspect the new file", kind: "independent_review" },
      ],
    });
    const analysis = { run: vi.fn().mockResolvedValue(RsiReportSchema.parse({
      schemaVersion: 1, id: "rsi_report_delivery", workspaceId: workspace.scope, trigger: "weekly", status: "complete",
      startedAt: now(), finishedAt: now(), opportunities: [RsiOpportunitySchema.parse({
        schemaVersion: 1, id: "rsi_candidate", workspaceId: workspace.scope, dimension: "goal-progress", type: "maintenance",
        title: spec.title, summary: spec.problem, acceptance: spec.acceptanceCriteria, paths: spec.allowedPaths, risk: "low",
        evidence: [{ kind: "source", ref: "result.txt", summary: "The committed result is stale" }],
        confidence: 1, value: 1, urgency: 1, effort: 0.1, goalAlignment: 1,
        fingerprint: "fixture", createdAt: now(), updatedAt: now(), evidenceAt: now(),
      })],
    })) };
    const opportunities = new OpportunityService({ store, now });
    const rsi = new ProjectRsiService({ store, goals, analysis: analysis as never, opportunities, policy: workspace.rsiPolicy, trustedCommands: [command], headSha: async () => baseSha, now });
    const confirmed = await (async () => {
      if (scenario === "rsi") {
        const report = await rsi.scan(workspace, "weekly", []);
        expect(report.opportunities).toEqual([expect.objectContaining({ status: "executing", goalId: expect.any(String), baselineSha: baseSha })]);
        return goals.get(report.opportunities[0].goalId!, workspace.scope);
      }
      const draft = await goals.create({ workspaceId: workspace.scope, rawInput: "Produce the requested result" });
      await goals.propose(draft.id, spec);
      return goals.confirm(draft.id, spec);
    })();
    const branch = `goal/${confirmed.id}`;
    const executor = Object.create(PaseoExecutor.prototype) as PaseoExecutor;
    vi.spyOn(executor, "startRun").mockImplementation(async (_workspace, _goal, run) => {
      git(project, "worktree", "add", "-q", "-b", branch, worktree, baseSha);
      await writeFile(join(worktree, "result.txt"), "after");
      await writeFile(join(worktree, "new.txt"), "requested file");
      Object.assign(run, { baseSha, worktreePath: worktree, ownerWorkspaceId: workspace.scope, workspaceId: "test-worktree" });
      return { status: "idle", workspaceId: "test-worktree", agentId: "implementer", lastMessage: "done" };
    });
    const github = new GitHubDelivery();
    const openPr = vi.spyOn(github, "createPr").mockImplementation(async ({ headSha }) => ({ headSha, url: "https://example.invalid/pull/1", number: 1 }));
    vi.spyOn(github, "waitForChecks").mockResolvedValue({ outcome: "passed", passed: true, checks: [{ name: "CI", status: "SUCCESS" }] });
    const merge = vi.spyOn(github, "merge").mockImplementation(async ({ reviewedSha }) => ({
      mergedSha: reviewedSha, mergedAt: now(),
    }));
    const reviewer = vi.fn(async () => {
      expect(await readFile(join(worktree, "evidence.txt"), "utf8")).toBe("checked");
      expect(git(worktree, "show", "HEAD:new.txt")).toBe("requested file");
      return 'PASS\n{"criteria":[{"id":"review","status":"passed","evidence":"Inspected new.txt in the implementation commit"}]}';
    });
    const options = { executor, reviewer, github, git: new GitDelivery({ cwd: project }), now,
      verifier: new Verifier({ isCommandAllowed: argv => JSON.stringify(argv) === JSON.stringify(command) }) };
    const pipeline = new WorkflowPipeline({ ...options, store });
    let runId: string;
    if (scenario === "mutating-check") {
      expect(await pipeline.run(workspace, confirmed)).toMatchObject({ status: "verification-failed" });
      expect((await store.list<EvidenceRecord>("evidence")).find(item => item.criterionId === "result")).toMatchObject({ status: "failed" });
      expect(reviewer).not.toHaveBeenCalled();
      expect(openPr).not.toHaveBeenCalled();
      expect(git(remote, "for-each-ref", "refs/heads")).toBe("");
      return;
    }
    if (scenario === "verification-restart") {
      git(project, "worktree", "add", "-q", "-b", branch, worktree, baseSha);
      await writeFile(join(worktree, "result.txt"), "after");
      await writeFile(join(worktree, "new.txt"), "requested file");
      git(worktree, "add", "result.txt", "new.txt");
      git(worktree, "commit", "-qm", "interrupted implementation");
      const headSha = git(worktree, "rev-parse", "HEAD");
      runId = "run_interrupted";
      await store.write("runs", runId, WorkflowRunSchema.parse({
        schemaVersion: 1, id: runId, goalId: confirmed.id, attempt: 1, status: "verifying",
        baseSha, headSha, worktreePath: worktree, ownerWorkspaceId: workspace.scope,
        workspaceId: "test-worktree", agentIds: [], plan: [], currentStep: "verify", startedAt: now(), specHash: confirmed.specHash,
      }));
      const running = transitionGoal(confirmed, { type: "start" });
      await store.write("goals", confirmed.id, transitionGoal(running, { type: "set", status: "verifying" }));
      const interruptedHead = git(worktree, "rev-parse", "HEAD");
      expect(await goals.get(confirmed.id)).toMatchObject({ status: "verifying" });
      expect(openPr).not.toHaveBeenCalled();
      const restarted = new WorkflowPipeline({ ...options, store: new StateStore(join(root, "state")) });
      ({ runId } = await restarted.resumeVerification(workspace, await goals.get(confirmed.id)));
      expect(git(worktree, "rev-parse", "HEAD")).toBe(interruptedHead);
    } else {
      ({ runId } = await pipeline.run(workspace, confirmed));
    }
    const head = git(remote, "rev-parse", `refs/heads/${branch}`);
    expect(git(project, "rev-parse", "HEAD")).toBe(baseSha);
    expect(git(remote, "diff", "--name-only", baseSha, head).split("\n")).toEqual(["new.txt", "result.txt"]);
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(merge).not.toHaveBeenCalled();
    const evidence = (await store.list<EvidenceRecord>("evidence")).filter(item => item.runId === runId);
    expect(evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: scenario === "rsi" ? "command" : "real_use", status: "passed", observedSha: head })]));
    expect(evidence.every(item => item.observedSha === head)).toBe(true);
    instant += 61 * 60_000;
    const restored = new StateStore(join(root, "state"));
    await new WorkflowPipeline({ ...options, store: restored }).resumePr(workspace, await goals.get(confirmed.id));
    const merged = await goals.get(confirmed.id);
    expect(merged).toMatchObject({ status: "merged", mergedSha: head });
    expect(merge).toHaveBeenCalledTimes(1);
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(openPr).toHaveBeenCalledTimes(1);
    if (scenario === "rsi") {
      expect(evidence.find(item => item.criterionId === "regression")).toMatchObject({
        status: "passed", observedSha: head, baselineProof: { sha: baseSha, exitCode: 1, matchedOutput: "stale result" },
      });
      await rsi.reconcileOutcomes([merged]);
      expect(await store.read("rsi-reports", "rsi_report_delivery")).toMatchObject({ opportunities: [{ status: "merged", goalId: merged.id }] });
      analysis.run.mockResolvedValueOnce(RsiReportSchema.parse({ schemaVersion: 1, id: "rsi_report_next", workspaceId: workspace.scope, trigger: "incremental", status: "complete", startedAt: now(), finishedAt: now() }));
      await rsi.scan(workspace, "incremental", [merged]);
      expect(analysis.run).toHaveBeenLastCalledWith(expect.objectContaining({
        recentOutcomes: [expect.objectContaining({ dimension: "goal-progress", status: "merged", mergeSha: head })],
      }));
      expect(await goals.list()).toHaveLength(1);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
