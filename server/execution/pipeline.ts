import { randomUUID } from "node:crypto";
import type { Effect, EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { WorkspaceConfig } from "../../shared/workspace";
import { DomainError } from "../errors";
import { transitionGoal } from "../goals/lifecycle";
import { StateStore } from "../state/store";
import type { GitDelivery, GitHubDelivery } from "../delivery";
import type { PaseoExecutor } from "./paseo";
import type { Verifier } from "../verification/verifier";
import { evaluateMerge } from "../security/policy";

export type PipelineOptions = {
  store: StateStore; executor: PaseoExecutor; verifier: Verifier; git: GitDelivery; github: GitHubDelivery; now?: () => string;
  reviewer?: (input: { goal: GoalRecord; run: WorkflowRun; cwd: string }) => Promise<string>;
};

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

  async resumeExisting(workspace: WorkspaceConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    const goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    const run = (await this.store.list<WorkflowRun>("runs")).filter((item) => item.goalId === goal.id).sort((a, b) => b.attempt - a.attempt)[0];
    if (!run) throw new DomainError("NOT_FOUND", "No run to resume");
    const execution = await this.executor.resumeRun(goal, run);
    await this.store.write("runs", run.id, run);
    return this.complete(workspace, goal, run, execution);
  }

  async resumePr(workspace: WorkspaceConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
    let goal = await this.store.read<GoalRecord>("goals", initial.id) ?? initial;
    if (!["pr-open", "reviewing"].includes(goal.status)) return { status: goal.status, runId: "" };
    const runs = (await this.store.list<WorkflowRun>("runs")).filter((run) => run.goalId === goal.id).sort((a, b) => b.attempt - a.attempt);
    const run = runs[0];
    if (!run?.headSha || !run.worktreePath) throw new DomainError("EFFECT_UNKNOWN", "PR run state is incomplete");
    const evidence = (await this.store.list<EvidenceRecord>("evidence")).filter((item) => item.runId === run.id);
    let effect = await this.store.read<Effect>("effects", `${goal.id}-pr`);
    if (effect?.status !== "confirmed" || !effect.prNumber) {
      const push = await this.store.read<Effect>("effects", `${goal.id}-push`);
      if (push?.status !== "confirmed") throw new DomainError("EFFECT_UNKNOWN", "Push was not confirmed");
      await this.effect(goal.id, "pr", "pending");
      const pr = await this.github.createPr({ workspace, goal, run, evidence, branch: `goal/${goal.id}`, headSha: run.headSha });
      await this.effect(goal.id, "pr", "confirmed", { prNumber: pr.number, sha: pr.headSha });
      effect = await this.store.read<Effect>("effects", `${goal.id}-pr`);
      const updatedGoal = transitionGoal(goal, { type: "set", status: "pr-open" });
      updatedGoal.mergeReadyAt = new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString();
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
    }
    if (!effect?.prNumber) throw new DomainError("EFFECT_UNKNOWN", "PR number is missing");
    const remoteHeadSha = await this.git.remoteHead(`goal/${goal.id}`, run.worktreePath);
    const decision = evaluateMerge({ workspace, goal, changedPaths: await this.git.changedPaths(run.baseSha ?? "HEAD~1", run.worktreePath), evidence, reviewedSha: run.headSha, remoteHeadSha, vetoWindowEnded: Date.parse(this.now()) >= Date.parse(goal.mergeReadyAt ?? "0"), humanStopped: goal.humanStopped });
    if (!decision.allowed) return { status: "awaiting-human", runId: run.id };
    const checks = await this.github.waitForChecks({ workspace, prNumber: effect.prNumber, headSha: run.headSha });
    if (!checks.passed) throw new DomainError("CHECKS_FAILED", "Required CI checks failed");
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

  async run(workspace: WorkspaceConfig, initial: GoalRecord): Promise<{ status: string; runId: string }> {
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
      throw error;
    }
    await this.store.write("runs", run.id, run);
    return this.complete(workspace, goal, run, execution);
  }

  private async complete(workspace: WorkspaceConfig, initialGoal: GoalRecord, run: WorkflowRun, execution: Awaited<ReturnType<PaseoExecutor["startRun"]>>): Promise<{ status: string; runId: string }> {
    let goal = initialGoal;
    let updatedGoal: GoalRecord;
    if (execution.status !== "idle") {
      updatedGoal = transitionGoal(goal, { type: execution.status === "permission" ? "block" : "fail", reason: execution.status === "permission" ? "Agent permission request requires a person" : execution.error });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: execution.status, runId: run.id };
    }
    run.status = "verifying"; run.currentStep = "verify"; run.usage = execution.usage;
    updatedGoal = transitionGoal(goal, { type: "set", status: "verifying" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    const cwd = run.worktreePath;
    if (!cwd) throw new DomainError("VERIFICATION_FAILED", "Execution returned no worktree path");
    const changedPaths = await this.git.changedPaths(run.baseSha ?? "HEAD~1", cwd);
    if (!changedPaths.length) {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "No changes produced" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: "no-changes", runId: run.id };
    }
    run.headSha = (await this.git.prepareBranch({ goal, run, changedPaths, message: `feat: ${goal.spec?.title ?? goal.id}\n\nGoal: ${goal.id}\nSpec: ${goal.specHash}\nEvidence is recorded against this HEAD in the goal-agent state store and PR body.` })).headSha;
    await this.store.write("runs", run.id, run);
    const criteria = goal.acceptance.filter((item) => item.kind !== "independent_review");
    const evidence = await this.verifier.verify({ run, criteria, cwd, reviewer: this.reviewer ? () => this.reviewer!({ goal, run, cwd }) : undefined });
    for (const item of evidence) await this.store.write("evidence", item.id, item);
    await this.store.write("runs", run.id, run);
    if (evidence.some((item) => item.required && item.status !== "passed")) {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "Required verification failed or was not run" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: "verification-failed", runId: run.id };
    }
    const currentBeforeReview = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforeReview && ["paused", "canceled", "rejected"].includes(currentBeforeReview.status)) return { status: "stopped", runId: run.id };
    updatedGoal = transitionGoal(goal, { type: "set", status: "reviewing" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    const reviewEvidence: EvidenceRecord = { schemaVersion: 1, id: randomUUID(), goalId: goal.id, runId: run.id, kind: "review", label: "Independent review", status: this.reviewer ? "passed" : "not_run", required: true, observedSha: run.headSha, createdAt: this.now(), summary: this.reviewer ? "PASS" : "No independent reviewer configured", reason: this.reviewer ? undefined : "Reviewer unavailable" };
    if (this.reviewer) {
      try {
        const result = await this.reviewer({ goal, run, cwd });
        const verdict = result.match(/^\s*(PASS|FAIL|BLOCKED)\b/)?.[1];
        reviewEvidence.status = verdict === "PASS" ? "passed" : "failed";
        reviewEvidence.summary = result.slice(-4000);
      } catch (error) { reviewEvidence.status = "failed"; reviewEvidence.summary = String(error); }
    }
    await this.store.write("evidence", reviewEvidence.id, reviewEvidence);
    evidence.push(reviewEvidence);
    if (reviewEvidence.status !== "passed") {
      updatedGoal = transitionGoal(goal, { type: "fail", reason: "Independent review did not pass" });
      await this.saveGoal(updatedGoal, goal);
      goal = updatedGoal;
      return { status: "review-failed", runId: run.id };
    }
    const currentBeforePush = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforePush && ["paused", "canceled", "rejected"].includes(currentBeforePush.status)) return { status: "stopped", runId: run.id };
    await this.effect(goal.id, "push", "pending", { branch: `goal/${goal.id}` });
    const pushed = await this.git.push({ goal, run, branch: `goal/${goal.id}` });
    run.headSha = pushed.headSha;
    if (run.headSha !== reviewEvidence.observedSha) throw new DomainError("HEAD_CHANGED", "Remote HEAD changed after review");
    await this.effect(goal.id, "push", "confirmed", { branch: `goal/${goal.id}`, sha: run.headSha });
    const currentBeforePr = await this.store.read<GoalRecord>("goals", goal.id);
    if (currentBeforePr && ["paused", "canceled", "rejected"].includes(currentBeforePr.status)) return { status: "stopped", runId: run.id };
    await this.effect(goal.id, "pr", "pending");
    const pr = await this.github.createPr({ workspace, goal, run, evidence, branch: `goal/${goal.id}`, headSha: run.headSha });
    await this.effect(goal.id, "pr", "confirmed", { prNumber: pr.number, sha: pr.headSha });
    updatedGoal = transitionGoal(goal, { type: "set", status: "pr-open" });
    updatedGoal.mergeReadyAt = new Date(Date.parse(this.now()) + workspace.vetoWindowMinutes * 60_000).toISOString();
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    run.status = "pr-open"; run.currentStep = "checks";
    await this.store.write("runs", run.id, run);
    const checks = await this.github.waitForChecks({ workspace, prNumber: pr.number, headSha: run.headSha });
    if (!checks.passed) throw new DomainError("CHECKS_FAILED", "Required CI checks failed");
    const remoteHeadSha = await this.git.remoteHead(`goal/${goal.id}`, cwd);
    const decision = evaluateMerge({ workspace, goal, changedPaths, evidence, reviewedSha: reviewEvidence.observedSha, remoteHeadSha, vetoWindowEnded: Date.parse(this.now()) >= Date.parse(goal.mergeReadyAt!), humanStopped: goal.humanStopped });
    await this.store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: this.now(), actor: "goal-agent", action: "merge.evaluate", goalId: goal.id, result: decision.allowed ? "allowed" : "blocked", details: { reason: decision.reason } });
    if (!decision.allowed) return { status: "awaiting-human", runId: run.id };
    updatedGoal = transitionGoal(goal, { type: "set", status: "merging" });
    await this.saveGoal(updatedGoal, goal);
    goal = updatedGoal;
    await this.effect(goal.id, "merge", "pending", { prNumber: pr.number, sha: reviewEvidence.observedSha });
    const merged = await this.github.merge({ workspace, prNumber: pr.number, reviewedSha: reviewEvidence.observedSha, remoteHeadSha, mergeMethod: workspace.mergeMethod });
    await this.effect(goal.id, "merge", "confirmed", { prNumber: pr.number, sha: merged.mergedSha });
    const mergedGoal = transitionGoal(goal, { type: "merge", sha: merged.mergedSha });
    mergedGoal.mergedAt = merged.mergedAt;
    await this.saveGoal(mergedGoal, goal);
    goal = mergedGoal;
    run.status = "merged"; run.finishedAt = merged.mergedAt; run.currentStep = "done";
    await this.store.write("runs", run.id, run);
    return { status: "merged", runId: run.id };
  }
}
