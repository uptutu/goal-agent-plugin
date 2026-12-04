import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import { hasRequiredEvidence } from "../security/policy";
import { hasRsiBaselineExpectation, isRequiredRsiBehavioralCheck } from "../rsi/policy";

type DeliveryEffectFact = {
  kind: string;
  status: string;
  branch?: string;
  sha?: string;
  prNumber?: number;
  reconciliation?: { result?: string };
};

type DeliveryEvidenceFact = {
  id: string;
  goalId: string;
  runId: string;
  kind: string;
  status: string;
  observedSha?: string | null;
  criterionId?: string;
  required?: boolean;
};

type DeliveryRunFact = {
  id: string;
  goalId: string;
  headSha?: string | null;
  baseSha?: string | null;
  worktreePath?: string | null;
  currentStep?: string | null;
  verificationEvidenceIds?: string[];
};

const REVIEWED_DELIVERY_STEPS = new Set([
  "review", "push", "pr", "pr-open", "checks", "delivery", "delivering", "merge", "merging",
]);

function matchesPushIntent(run: DeliveryRunFact, effect?: DeliveryEffectFact): effect is DeliveryEffectFact {
  return run.currentStep === "push" && Boolean(run.headSha)
    && effect?.kind === "push" && effect.branch === `goal/${run.goalId}` && effect.sha === run.headSha;
}

export function isVerifiedAbsentPush(run: DeliveryRunFact, effect?: DeliveryEffectFact): boolean {
  return matchesPushIntent(run, effect) && effect.status === "failed" && effect.reconciliation?.result === "verified-absent";
}

export function deliveryEvidenceRun(run: WorkflowRun, runs: WorkflowRun[]): WorkflowRun | undefined {
  let current = run;
  while (current.recoveryAction === "retry-delivery") {
    const source = runs.find(item => item.id === current.retryOfRunId);
    if (!source || !(source.attempt < current.attempt) || source.goalId !== run.goalId
      || source.ownerWorkspaceId !== run.ownerWorkspaceId || source.workspaceId !== run.workspaceId
      || source.specHash !== run.specHash || source.baseSha !== run.baseSha || source.baseBranch !== run.baseBranch
      || source.headSha !== run.headSha || source.worktreePath !== run.worktreePath
      || JSON.stringify(source.verificationEvidenceIds) !== JSON.stringify(run.verificationEvidenceIds)) return;
    current = source;
  }
  return current;
}

export function hasConfirmedDeliveryRecoverySource(
  goal: Pick<GoalRecord, "id" | "kind" | "acceptance" | "spec">,
  run: DeliveryRunFact,
  effects: DeliveryEffectFact[],
  records: DeliveryEvidenceFact[],
  allowUnreconciledPush = false,
  evidenceRunId = run.id,
): boolean {
  const step = run.currentStep?.toLowerCase();
  if (run.goalId !== goal.id || !run.headSha || !run.baseSha || !run.worktreePath || !step || !REVIEWED_DELIVERY_STEPS.has(step) ||
    !run.verificationEvidenceIds?.length) return false;
  const pushes = effects.filter(effect => effect.kind === "push");
  if (pushes.length !== 1 || pushes[0].sha !== run.headSha) return false;
  const push = pushes[0];
  if (push.status !== "confirmed" && !(effects.length === 1 && matchesPushIntent(run, push)
    && (isVerifiedAbsentPush(run, push) || allowUnreconciledPush && (push.status === "pending" || push.status === "unknown")))) return false;
  const pullRequests = effects.filter(effect => effect.kind === "pr");
  if (pullRequests.length > 1) return false;
  const pullRequest = pullRequests[0];
  if (pullRequest) {
    if (pullRequest.sha !== run.headSha) return false;
    const confirmed = pullRequest.status === "confirmed" &&
      Number.isSafeInteger(pullRequest.prNumber) && (pullRequest.prNumber ?? 0) > 0;
    const requiresReconciliation = pullRequest.status === "pending" || pullRequest.status === "unknown";
    const verifiedAbsent = pullRequest.status === "failed" &&
      pullRequest.reconciliation?.result === "verified-absent";
    if (!confirmed && !requiresReconciliation && !verifiedAbsent) return false;
  }
  const ids = new Set(run.verificationEvidenceIds);
  if (ids.size !== run.verificationEvidenceIds.length) return false;
  const sourceEvidence = records.filter(item => ids.has(item.id) && item.goalId === run.goalId);
  if (sourceEvidence.length !== ids.size || new Set(sourceEvidence.map(item => item.id)).size !== ids.size ||
    !sourceEvidence.every(item =>
      item.runId === evidenceRunId &&
      ["command", "red", "break", "review", "real_use", "diff", "pr", "screenshot"].includes(item.kind) &&
      ["passed", "failed", "not_run"].includes(item.status))) return false;
  const evidence = sourceEvidence as EvidenceRecord[];
  const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
  const rsiEvidenceValid = goal.kind !== "rsi" || criteria.filter(isRequiredRsiBehavioralCheck).every(criterion =>
    hasRsiBaselineExpectation(criterion) && run.baseSha && run.baseSha !== run.headSha && evidence.some(item => {
      const proof = item.baselineProof;
      return item.criterionId === criterion.id &&
        item.kind === criterion.kind && item.status === "passed" && item.observedSha === run.headSha &&
        item.exitCode === 0 && JSON.stringify(item.command) === JSON.stringify(criterion.command) &&
        proof?.sha === run.baseSha && proof?.exitCode === criterion.baselineExpectedExitCode &&
        proof?.matchedOutput === criterion.baselineExpectedOutput;
    }));
  return criteria.some(criterion => criterion.required) &&
    hasRequiredEvidence(goal as unknown as GoalRecord, evidence, run.headSha) &&
    rsiEvidenceValid &&
    sourceEvidence.some(item => item.kind === "review" && item.status === "passed" && item.observedSha === run.headSha) &&
    sourceEvidence.every(item =>
      (item.required === false || item.status === "passed") &&
      (item.required === false && item.status === "not_run"
        ? !item.observedSha || item.observedSha === run.headSha
        : item.observedSha === run.headSha));
}

