import { EvidenceRecordSchema, type EvidenceRecord, type GoalRecord, type WorkflowRun } from "../../shared/model";
import { hasRequiredEvidence } from "../security/policy";
import { hasRsiBaselineExpectation, isRequiredRsiBehavioralCheck } from "../rsi/policy";

export type VerificationAssessment = {
  outcome: "passed" | "failed" | "not_run"; reason: string; evidenceIds: string[];
};

export function assessVerification(goal: GoalRecord, run: WorkflowRun, records: EvidenceRecord[]): VerificationAssessment {
  const evidenceIds = run.verificationEvidenceIds ?? [];
  const result = (outcome: VerificationAssessment["outcome"], reason: string): VerificationAssessment => ({ outcome, reason, evidenceIds });
  if (!run.headSha) return result("not_run", "the run has no recorded head");
  if (!goal.specHash || run.specHash !== goal.specHash) return result("not_run", "the run is not bound to the current specification");
  if (!evidenceIds.length) return result("not_run", "the run recorded no verification evidence");
  const ids = new Set(evidenceIds);
  if (ids.size !== evidenceIds.length) return result("not_run", "the active evidence identifiers are duplicated");
  const selected = records.filter(item => ids.has(item.id));
  if (selected.length !== ids.size || new Set(selected.map(item => item.id)).size !== ids.size) {
    return result("not_run", "verification evidence records are missing or duplicated");
  }
  const evidence: EvidenceRecord[] = [];
  for (const record of selected) {
    const parsed = EvidenceRecordSchema.safeParse(record);
    if (!parsed.success) return result("not_run", "verification evidence is invalid");
    evidence.push(parsed.data);
  }
  if (evidence.some(item => item.goalId !== goal.id || item.runId !== run.id)) return result("not_run", "the evidence belongs to another run or goal");
  if (evidence.some(item => item.observedSha !== run.headSha)) return result("not_run", "the evidence has no current commit or was observed on another commit");
  const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
  if (!criteria.some(criterion => criterion.required)) return result("not_run", "the goal has no required acceptance criteria");
  if (evidence.some(item => item.kind === "review" && item.status === "failed")) return result("failed", "independent review failed");
  if (evidence.some(item => item.required && item.status === "failed")) return result("failed", "a required verification check failed");
  if (evidence.some(item => item.required && item.status !== "passed")) return result("not_run", "a required check was not run");
  if (!hasRequiredEvidence(goal, evidence, run.headSha)) return result("not_run", "a required criterion has no passing evidence for this head");
  for (const criterion of criteria) {
    const kind = criterion.kind === "independent_review" ? "review" : criterion.kind === "objective_gate" ? "command" : criterion.kind;
    if (evidence.filter(item => item.criterionId === criterion.id && item.kind === kind).length > 1) {
      return result("not_run", "a criterion has duplicate evidence");
    }
    if (goal.kind === "rsi" && isRequiredRsiBehavioralCheck(criterion) && (!hasRsiBaselineExpectation(criterion)
      || !run.baseSha || run.baseSha === run.headSha || !evidence.some(item => item.criterionId === criterion.id
        && item.kind === criterion.kind && item.status === "passed" && item.exitCode === 0
        && JSON.stringify(item.command) === JSON.stringify(criterion.command)
        && item.baselineProof?.sha === run.baseSha && item.baselineProof?.exitCode === criterion.baselineExpectedExitCode
        && item.baselineProof?.matchedOutput === criterion.baselineExpectedOutput))) {
      return result("not_run", "required RSI baseline proof is missing");
    }
  }
  if (!evidence.some(item => item.kind === "review" && item.status === "passed")) return result("not_run", "independent review of this head is missing");
  return result("passed", "every required criterion and independent review of this head passed");
}
