import { randomUUID } from "node:crypto";
import type { AcceptanceCriterion, Effect, EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { transitionGoal } from "../goals/lifecycle";
import { StateStore } from "../state/store";
import type { GitDelivery, GitHubDelivery } from "../delivery";
import { NO_CHANGES } from "../delivery";
import type { PaseoExecutor } from "./paseo";
import { hasRsiBaselineExpectation, isRequiredRsiBehavioralCheck } from "../rsi/policy";
import type { Verifier } from "../verification/verifier";
import { evaluateReview } from "../verification/review";
import { evaluateMerge, hasRequiredEvidence } from "../security/policy";

/**
 * The independent reviewer. It receives the confirmed goal — which carries the acceptance
 * criteria — together with the criteria under review, and answers with a first-line verdict
 * of PASS, FAIL or BLOCKED followed by a JSON criteria report. The parser and the per
 * criterion evaluation live in `server/verification/review`; the pipeline only decides what
 * is reviewed, what is recorded and when the delivery may continue.
 */
export type Reviewer = (input: { goal: GoalRecord; run: WorkflowRun; cwd: string; criteria: AcceptanceCriterion[] }) => Promise<string>;

export type PipelineOptions = {
  store: StateStore; executor: PaseoExecutor; verifier: Verifier; git: GitDelivery; github: GitHubDelivery; now?: () => string;
  reviewer?: Reviewer;
};

/** The step a resumed run continues from. */
type ResumePoint = "prepare" | "verify";

function hasRsiBehavioralEvidence(goal: GoalRecord, run: WorkflowRun, evidence: EvidenceRecord[]): boolean {
  if (goal.kind !== "rsi") return true;
  const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
  return criteria.filter(isRequiredRsiBehavioralCheck).every(criterion =>
    hasRsiBaselineExpectation(criterion) && run.baseSha && run.baseSha !== run.headSha && evidence.some(item => {
      const proof = item.baselineProof;
      return item.runId === run.id && item.goalId === goal.id && item.criterionId === criterion.id
        && item.kind === criterion.kind && item.status === "passed" && item.observedSha === run.headSha && item.exitCode === 0
        && JSON.stringify(item.command) === JSON.stringify(criterion.command)
        && proof?.sha === run.baseSha && proof?.exitCode === criterion.baselineExpectedExitCode
        && proof.matchedOutput === criterion.baselineExpectedOutput;
    }));
}

export class WorkflowPipeline {
  private store: StateStore;
  private executor: PaseoExecutor;
  private verifier: Verifier;
  private git: GitDelivery;
  private github: GitHubDelivery;
  private now: () => string;
  private reviewer?: PipelineOptions["reviewer"];
  constructor(options: PipelineOptions) {
    this.store = options.store; this.executor = options.executor; this.verifier = options.verifier;
    this.git = options.git; this.github = options.github; this.now = options.now ?? (() => new Date().toISOString()); this.reviewer = options.reviewer;
  }

  private async saveGoal(goal: GoalRecord, previous: GoalRecord = goal) {
    const saved = await this.store.compareAndSwap<GoalRecord>("goals", goal.id, (current) => current?.status === previous.status && current.revision === previous.revision, { ...goal, revision: goal.revision + 1 });
    if (!saved) throw new DomainError("GOAL_CHANGED", "Goal changed while the pipeline was running");
    goal.revision++;
  }
  private async effect(goalId: string, kind: "push" | "pr" | "merge", status: "pending" | "confirmed", extra: Record<string, unknown> = {}) {
    const id = `${goalId}-${kind}`;
    await this.store.write("effects", id, { schemaVersion: 1, id, goalId, kind, status, ...extra });
  }

  /**
   * Resolves the human veto window. A record without a usable deadline gets a full window
   * back, counted from now, and the window is never treated as ended while it is open: a
   * missing deadline may delay a merge, never allow an early one.
   */
  private async vetoDeadline(workspace: ProjectConfig, goal: GoalRecord): Promise<{ goal: GoalRecord; ended: boolean }> {
    const recorded = goal.mergeReadyAt ? Date.parse(goal.mergeReadyAt) : Number.NaN;
    if (!Number.isFinite(recorded)) {
      const restored: GoalRecord = { ...goal, mergeReadyAt: new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString() };
      await this.saveGoal(restored, goal);
      return { goal: restored, ended: false };
    }
    return { goal, ended: Date.parse(this.now()) >= recorded };
  }

  async resumeExisting(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    const run = (await this.store.list<WorkflowRun>("runs")).filter((item) => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    if (!run) throw new DomainError("NOT_FOUND", "No run to resume");
    const execution = await this.executor.resumeRun(goal, run);
    await this.store.write("runs", run.id, run);
    return this.complete(workspace, goal, run, execution);
  }

  /**
   * Continues a run whose verification was interrupted. The commit that was already reviewed
   * is kept: the delivery resumes at the verification and never rewrites the worktree.
   */
  async resumeVerification(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (goal.status !== "verifying") return { status: goal.status, runId: "" };
    const run = (await this.store.list<WorkflowRun>("runs")).filter((item) => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    if (!run) throw new DomainError("NOT_FOUND", "No run to resume");
    if (!run.baseSha || !run.headSha || !run.worktreePath) throw new DomainError("EFFECT_UNKNOWN", "Run has no verification commit or baseline to resume");
    const outbound = (await this.store.list<Effect>("effects")).some(effect => effect.goalId === goal.id);
    if (outbound || await this.git.headSha(run.worktreePath) !== run.headSha || await this.git.hasTrackedChanges(run.worktreePath)) {
      const reason = outbound ? "Inspect the recorded external delivery before resuming verification" : `Restore the tracked worktree to ${run.headSha} before resuming verification`;
      await this.saveGoal(transitionGoal(goal, { type: "block", reason }), goal);
      return { status: "blocked", runId: run.id };
    }
    return this.verifyAndDeliver(workspace, goal, run, "verify");
  }

  async resumePr(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    let goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (!["pr-open", "reviewing"].includes(goal.status)) return { status: goal.status, runId: "" };
    const runs = (await this.store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goal.id).sort((a, b) => b.attempt - a.attempt);
    const run = runs[0];
    if (!run?.headSha || !run.worktreePath) throw new DomainError("EFFECT_UNKNOWN", "PR run state is incomplete");
    if (!run.baseSha) {
      await this.saveGoal(transitionGoal(goal, { type: "block", reason: "The reviewed baseline is missing. Inspect the open PR and verify its changed paths before delivery." }), goal);
      return { status: "blocked", runId: run.id };
    }
    const verificationIds = run.verificationEvidenceIds && new Set(run.verificationEvidenceIds);
    const evidence = (await this.store.list<EvidenceRecord>("evidence")).filter(item =>
      item.runId === run.id && item.goalId === goal.id && (!verificationIds || verificationIds.has(item.id)));
    if (!hasRequiredEvidence(goal, evidence, run.headSha) || !hasRsiBehavioralEvidence(goal, run, evidence)) {
      await this.saveGoal(transitionGoal(goal, { type: "block", reason: `Missing criterion evidence for ${run.headSha}. Inspect the open PR and repeat acceptance before delivery.` }), goal);
      return { status: "blocked", runId: run.id };
    }
    if (verificationIds && (evidence.length !== verificationIds.size || evidence.some(item => item.observedSha !== run.headSha))) {
      throw new DomainError("VERIFICATION_FAILED", "The verification evidence recorded for this commit is incomplete");
    }
    let effect = await this.store.read<Effect>("effects", `${goal.id}-pr`);
    if (effect?.status !== "confirmed" || !effect.prNumber) {
      const push = await this.store.read<Effect>("effects", `${goal.id}-push`);
      // The push of the reviewed commit has to be confirmed: without it there is nothing to
      // open a pull request for. A pull request that was never opened is opened here, and one
      // that exists is reused — `createPr` never opens a second one for the same branch.
      if (push?.status !== "confirmed" || push.sha !== run.headSha) throw new DomainError("EFFECT_UNKNOWN", "Reconcile the PR and the push of the reviewed commit before resuming");
      const branch = `goal/${goal.id}`;
      // The pending intent names the branch and the reviewed commit, so a recovery finds this
      // pull request again instead of opening a second one.
      await this.effect(goal.id, "pr", "pending", { branch, sha: run.headSha });
      // The branch on the remote has to carry the reviewed commit before a pull request is opened.
      const remoteHead = await this.git.remoteHead(branch, run.worktreePath);
      if (remoteHead !== run.headSha) throw new DomainError("HEAD_CHANGED", "The remote branch does not carry the reviewed commit");
      const pr = await this.github.createPr({ workspace, goal, run, evidence, branch, headSha: run.headSha });
      if (pr.headSha !== run.headSha) throw new DomainError("HEAD_CHANGED", "The pull request does not carry the reviewed commit");
      await this.effect(goal.id, "pr", "confirmed", { branch, sha: pr.headSha, prNumber: pr.number });
      effect = await this.store.read<Effect>("effects", `${goal.id}-pr`);
      const updatedGoal = transitionGoal(goal, { type: "set", status: "pr-open" });
      updatedGoal.mergeReadyAt = new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString();
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
    }
    if (!effect?.prNumber) throw new DomainError("EFFECT_UNKNOWN", "PR number is missing");
    const deadline = await this.vetoDeadline(workspace, goal);
    goal = deadline.goal;
    const remoteHeadSha = await this.git.remoteHead(`goal/${goal.id}`, run.worktreePath);
    // Risk is judged on the committed change that was reviewed. Files the verification run
    // produced afterwards — an evidence artifact, for instance — are not part of the delivery.
    const changedPaths = await this.git.diffPaths(run.baseSha, run.headSha, run.worktreePath);
    const decision = evaluateMerge({ workspace, goal, changedPaths, evidence, reviewedSha: run.headSha, remoteHeadSha, vetoWindowEnded: deadline.ended, humanStopped: goal.humanStopped });
    if (!decision.allowed) return { status: "awaiting-human", runId: run.id };
    const checks = await this.github.waitForChecks({ workspace, prNumber: effect.prNumber, headSha: run.headSha });
    if (checks.outcome === "failed") {
      const failedGoal = transitionGoal(goal, { type: "fail", reason: "Required CI checks failed" });
      await this.saveGoal(failedGoal, goal);
      return { status: "checks-failed", runId: run.id };
    }
    if (checks.outcome === "pending") {
      // The checks are still queued. The pull request stays open and the goal stays active,
      // so the delivery is retried on the same pull request once they report.
      await this.store.write("runs", run.id, { ...run, currentStep: "checks" });
      return { status: "checks-pending", runId: run.id };
    }
    const updatedGoal = transitionGoal(goal, { type: "set", status: "merging" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    await this.effect(goal.id, "merge", "pending", { prNumber: effect.prNumber, sha: run.headSha });
    const merged = await this.github.merge({ workspace, prNumber: effect.prNumber, reviewedSha: run.headSha, remoteHeadSha, mergeMethod: workspace.mergeMethod });
    await this.effect(goal.id, "merge", "confirmed", { prNumber: effect.prNumber, sha: merged.mergedSha });
    const mergedGoal = transitionGoal(goal, { type: "merge", sha: merged.mergedSha });
    mergedGoal.mergedAt = merged.mergedAt;
    await this.saveGoal(mergedGoal, goal);
    goal = mergedGoal;
    run.status = "merged"; run.finishedAt = merged.mergedAt;
    await this.store.write("runs", run.id, run);
    return { status: "merged", runId: run.id };
  }

  async run(workspace: ProjectConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    let goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (workspace.automationMode === "observe") {
      const observed = transitionGoal(goal, { type: "block", reason: "Observe mode: no code changes are created" });
      await this.saveGoal(observed, goal);
      return { status: "observe", runId: "" };
    }
    const prior = (await this.store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goal.id);
    const run: WorkflowRun = { schemaVersion: 1, id: `run_${randomUUID()}`, goalId: goal.id, attempt: prior.length + 1, status: "running", agentIds: [], plan: [], currentStep: "implement", startedAt: this.now() };
    await this.store.write("runs", run.id, run);
    const updatedGoal = transitionGoal(goal, { type: "start" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;

    let execution: Awaited<ReturnType<PaseoExecutor["startRun"]>>;
    try {
      execution = await this.executor.startRun(workspace, goal, run);
    } catch (error) {
      const current = await this.store.read<GoalRecord>("goals", goal.id);
      if (current && ["paused", "canceled", "rejected"].includes(current.status)) return { status: "stopped", runId: run.id };
      if (error instanceof DomainError && error.code === "WORKFLOW_NOT_READY") {
        const blocked = transitionGoal(current ?? goal, { type: "block", reason: error.message });
        await this.saveGoal(blocked, current ?? goal);
        return { status: "blocked", runId: run.id };
      }
      throw error;
    }
    await this.store.write("runs", run.id, run);
    return this.complete(workspace, goal, run, execution);
  }

  private async complete(workspace: ProjectConfig, initialGoal: GoalRecord, run: WorkflowRun, execution: Awaited<ReturnType<PaseoExecutor["startRun"]>>): Promise<{ status: string; runId: string }> {
    let goal = initialGoal;
    if (execution.status !== "idle") {
      const updatedGoal = transitionGoal(goal, { type: execution.status === "permission" ? "block" : "fail", reason: execution.status === "permission" ? "Agent permission request requires a person" : execution.error });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: execution.status, runId: run.id };
    }
    run.status = "verifying"; run.currentStep = "verify"; run.usage = execution.usage;
    const updatedGoal = transitionGoal(goal, { type: "set", status: "verifying" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    return this.verifyAndDeliver(workspace, goal, run, "prepare");
  }

  /**
   * Runs the delivery from the given step: prepare the commit, verify it, review it, push it,
   * open the pull request and merge it once every gate allows it.
   */
  private async verifyAndDeliver(workspace: ProjectConfig, initialGoal: GoalRecord, run: WorkflowRun, start: ResumePoint): Promise<{ status: string; runId: string }> {
    let goal = initialGoal;
    let updatedGoal: GoalRecord;
    const cwd = run.worktreePath;
    if (!cwd) throw new DomainError("VERIFICATION_FAILED", "Execution returned no worktree path");
    const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
    if (goal.kind === "rsi" && criteria.some(isRequiredRsiBehavioralCheck) && !run.baseSha) {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "RSI Red or Break requires a recorded baseline commit" });
      await this.saveGoal(updatedGoal, goal);
      return { status: "verification-failed", runId: run.id };
    }
    const baseSha = run.baseSha ?? await this.git.headSha(cwd);
    let changedPaths: string[] = [];

    if (start === "prepare") {
      const headSha = await this.git.headSha(cwd);
      const changed = await this.git.changedPaths(baseSha, cwd);
      if (!changed.length && headSha === baseSha) {
        updatedGoal = transitionGoal(goal, { type: "fail", reason: "No changes produced" });
        await this.saveGoal(updatedGoal, goal);
        goal = updatedGoal;
        return { status: "no-changes", runId: run.id };
      }
      let prepared: { branch: string; headSha: string; changedPaths: string[] };
      try {
        prepared = await this.git.prepareBranch({ goal, run, baseSha, message: `feat: ${goal.spec?.title ?? goal.id}\n\nGoal: ${goal.id}\nSpec: ${goal.specHash}\nEvidence is recorded against this HEAD in the goal-agent state store and PR body.` });
      } catch (error) {
        if (error instanceof DomainError && error.message === NO_CHANGES) {
          updatedGoal = transitionGoal(goal, { type: "fail", reason: "No changes produced" });
          await this.saveGoal(updatedGoal, goal);
          goal = updatedGoal;
          return { status: "no-changes", runId: run.id };
        }
        throw error;
      }
      // The delivered commit is the reviewed commit from here on: the run keeps this SHA so
      // the review, the pull request and the merge all name the same change.
      run.headSha = prepared.headSha;
      run.baseSha = baseSha;
      changedPaths = prepared.changedPaths;
      await this.store.write("runs", run.id, run);
    } else {
      changedPaths = await this.git.diffPaths(baseSha, run.headSha as string, cwd);
    }

    const currentBeforeReview = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforeReview && ["paused", "canceled", "rejected"].includes(currentBeforeReview.status)) return { status: "stopped", runId: run.id };
    const reviewCriteria = criteria.filter((item) => item.kind === "independent_review");
    let reviewOutput: string | undefined;
    const assertVerifiedTree = async () => {
      if (await this.git.headSha(cwd) !== run.headSha || await this.git.hasTrackedChanges(cwd)) {
        throw new DomainError("VERIFICATION_FAILED", `Tracked worktree content changed while verifying ${run.headSha}`);
      }
    };
    const evidence = await this.verifier.verify({
      run, criteria, cwd, goalKind: goal.kind, assertVerifiedTree,
      reviewer: this.reviewer ? async () => {
        reviewOutput = await (this.reviewer as Reviewer)({ goal, run, cwd, criteria });
        return reviewOutput;
      } : undefined,
    });
    for (const item of evidence) await this.store.write("evidence", item.id, item);
    run.verificationEvidenceIds = evidence.map((item) => item.id);
    await this.store.write("runs", run.id, run);
    if (evidence.some((item) => item.required && item.status !== "passed") || !hasRequiredEvidence(goal, evidence, run.headSha!)
      || !hasRsiBehavioralEvidence(goal, run, evidence)) {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "Required verification failed or was not run" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: "verification-failed", runId: run.id };
    }
    updatedGoal = transitionGoal(goal, { type: "set", status: "reviewing" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    if (reviewCriteria.length) {
      // The reviewer answered per criterion. Its overall verdict is mandatory before the
      // delivery continues, also when the only criterion that asked for a review was optional.
      const verdict = reviewOutput ? evaluateReview(reviewOutput, reviewCriteria).effectiveVerdict : "FAIL";
      if (verdict !== "PASS") {
        updatedGoal = transitionGoal(goal, { type: "fail", reason: "Independent review did not pass" });
        await this.saveGoal(updatedGoal, goal);
        goal = updatedGoal;
        return { status: "review-failed", runId: run.id };
      }
    } else {
      // No criterion asks for an independent review, so the reviewer answers for the change
      // as a whole and its verdict is the recorded review of this HEAD.
      const reviewEvidence = await this.overallReview(goal, run, cwd);
      await this.store.write("evidence", reviewEvidence.id, reviewEvidence);
      run.verificationEvidenceIds = [...(run.verificationEvidenceIds ?? []), reviewEvidence.id];
      await this.store.write("runs", run.id, run);
      evidence.push(reviewEvidence);
      if (reviewEvidence.status !== "passed") {
        updatedGoal = transitionGoal(goal, { type: "fail", reason: "Independent review did not pass" });
        await this.saveGoal(updatedGoal, goal);
        goal = updatedGoal;
        return { status: "review-failed", runId: run.id };
      }
    }
    const currentBeforePush = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforePush && ["paused", "canceled", "rejected"].includes(currentBeforePush.status)) return { status: "stopped", runId: run.id };
    await assertVerifiedTree();
    const branch = `goal/${goal.id}`;
    // The pending push records the SHA that is expected on the remote, so a recovery can tell
    // a confirmed push from a branch that carries something else.
    await this.effect(goal.id, "push", "pending", { branch, sha: run.headSha });
    const pushed = await this.git.push({ goal, run, branch, sha: run.headSha });
    if (pushed.headSha !== run.headSha) throw new DomainError("HEAD_CHANGED", "Remote HEAD changed after review");
    await this.effect(goal.id, "push", "confirmed", { branch, sha: pushed.headSha });
    const currentBeforePr = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforePr && ["paused", "canceled", "rejected"].includes(currentBeforePr.status)) return { status: "stopped", runId: run.id };
    // The pending intent names the branch and the reviewed commit, so a recovery finds this
    // pull request again instead of opening a second one.
    await this.effect(goal.id, "pr", "pending", { branch, sha: run.headSha });
    // The branch on the remote has to carry the reviewed commit before a pull request is opened.
    const remoteHead = await this.git.remoteHead(branch, cwd);
    if (remoteHead !== run.headSha) throw new DomainError("HEAD_CHANGED", "The remote branch does not carry the reviewed commit");
    const pr = await this.github.createPr({ workspace, goal, run, evidence, branch, headSha: run.headSha });
    if (pr.headSha !== run.headSha) throw new DomainError("HEAD_CHANGED", "The pull request does not carry the reviewed commit");
    await this.effect(goal.id, "pr", "confirmed", { branch, sha: pr.headSha, prNumber: pr.number });
    updatedGoal = transitionGoal(goal, { type: "set", status: "pr-open" });
    updatedGoal.mergeReadyAt = new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString();
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    run.status = "pr-open"; run.currentStep = "checks";
    await this.store.write("runs", run.id, run);
    const deadline = await this.vetoDeadline(workspace, goal);
    goal = deadline.goal;
    const remoteHeadSha = await this.git.remoteHead(branch, cwd);
    const decision = evaluateMerge({ workspace, goal, changedPaths, evidence, reviewedSha: run.headSha, remoteHeadSha, vetoWindowEnded: deadline.ended, humanStopped: goal.humanStopped });
    await this.store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: this.now(), actor: "goal-agent", action: "merge.evaluate", goalId: goal.id, result: decision.allowed ? "allowed" : "blocked", details: { reason: decision.reason } });
    if (!decision.allowed) return { status: "awaiting-human", runId: run.id };
    const checks = await this.github.waitForChecks({ workspace, prNumber: pr.number, headSha: run.headSha });
    if (checks.outcome === "failed") {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "Required CI checks failed" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: "checks-failed", runId: run.id };
    }
    if (checks.outcome === "pending") {
      // The checks are still queued. The pull request stays open and the goal stays active,
      // so the delivery is retried on the same pull request once they report.
      await this.store.write("runs", run.id, { ...run, currentStep: "checks" });
      return { status: "checks-pending", runId: run.id };
    }
    updatedGoal = transitionGoal(goal, { type: "set", status: "merging" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    await this.effect(goal.id, "merge", "pending", { prNumber: pr.number, sha: run.headSha });
    const merged = await this.github.merge({ workspace, prNumber: pr.number, reviewedSha: run.headSha, remoteHeadSha, mergeMethod: workspace.mergeMethod });
    await this.effect(goal.id, "merge", "confirmed", { prNumber: pr.number, sha: merged.mergedSha });
    const mergedGoal = transitionGoal(goal, { type: "merge", sha: merged.mergedSha });
    mergedGoal.mergedAt = merged.mergedAt;
    await this.saveGoal(mergedGoal, goal);
    goal = mergedGoal;
    run.status = "merged"; run.finishedAt = merged.mergedAt; run.currentStep = "done";
    await this.store.write("runs", run.id, run);
    return { status: "merged", runId: run.id };
  }

  /** The review of the change as a whole, used when no criterion asks for an independent review. */
  private async overallReview(goal: GoalRecord, run: WorkflowRun, cwd: string): Promise<EvidenceRecord> {
    const base: Omit<EvidenceRecord, "status"> = {
      schemaVersion: 1, id: randomUUID(), goalId: goal.id, runId: run.id, kind: "review",
      label: "Independent review", required: true, observedSha: run.headSha, createdAt: this.now(), summary: "",
    };
    if (!this.reviewer) return { ...base, status: "not_run", summary: "No independent reviewer configured", reason: "Reviewer unavailable" };
    try {
      const result = await this.reviewer({ goal, run, cwd, criteria: [] });
      const verdict = result.match(/^\s*(PASS|FAIL|BLOCKED)\b/)?.[1]?.toUpperCase();
      return { ...base, status: verdict === "PASS" ? "passed" : "failed", summary: result.slice(-4000), reason: verdict ? undefined : "Unparseable independent review" };
    } catch (error) {
      return { ...base, status: "failed", summary: String(error) };
    }
  }
}
