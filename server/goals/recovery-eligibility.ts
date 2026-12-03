import type { EvidenceRecord, GoalRecord } from "../../shared/model";
import { hasRequiredEvidence } from "../security/policy";
import { hasRsiBaselineExpectation, isRequiredRsiBehavioralCheck } from "../rsi/policy";

type DeliveryEffectFact = {
  kind: string;
  status: string;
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

export function hasConfirmedDeliveryRecoverySource(
  goal: Pick<GoalRecord, "id" | "kind" | "acceptance" | "spec">,
  run: DeliveryRunFact,
  effects: DeliveryEffectFact[],
  records: DeliveryEvidenceFact[],
): boolean {
  const step = run.currentStep?.toLowerCase();
  if (!run.headSha || !run.baseSha || !run.worktreePath || !step || !REVIEWED_DELIVERY_STEPS.has(step) ||
    !run.verificationEvidenceIds?.length) return false;
  const pushes = effects.filter(effect => effect.kind === "push");
  if (pushes.length !== 1 || pushes[0]?.status !== "confirmed" || pushes[0].sha !== run.headSha) return false;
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
  const sourceEvidence = records.filter(item => ids.has(item.id) && item.goalId === run.goalId && item.runId === run.id);
  if (sourceEvidence.length !== ids.size ||
    !sourceEvidence.every(item =>
      item.goalId === goal.id && item.runId === run.id &&
      ["command", "red", "break", "review", "real_use", "diff", "pr", "screenshot"].includes(item.kind) &&
      ["passed", "failed", "not_run"].includes(item.status))) return false;
  const evidence = sourceEvidence as EvidenceRecord[];
  const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
  const rsiEvidenceValid = goal.kind !== "rsi" || criteria.filter(isRequiredRsiBehavioralCheck).every(criterion =>
    hasRsiBaselineExpectation(criterion) && run.baseSha && run.baseSha !== run.headSha && evidence.some(item => {
      const proof = item.baselineProof;
      return item.goalId === goal.id && item.runId === run.id && item.criterionId === criterion.id &&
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

