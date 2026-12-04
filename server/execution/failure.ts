import type { Effect, EvidenceRecord, FailureDiagnosis, GoalRecord, WorkflowRun } from "../../shared/model";
import type { StateStore } from "../state/store";
import { redact } from "../security/command";

const repositoryFailure = /\b(?:AssertionError|Assertion failed|assertion `[^`]+` failed|TS\d{4}:|Test Suites:\s+[1-9]\d*\s+failed|FAIL\s+\S+\.(?:test|spec)\.\w+|FAILED\s+\S+::\S+|FAIL:\s+Test\w+|error\[E\d{4}\])/i;
const runtimeFailure = /\b(?:EACCES|EPERM|ENOSPC|EDQUOT|ENOMEM|EAI_AGAIN|ETIMEDOUT|ECONN\w+|ENOTFOUND|ENOENT|ERR_MODULE_NOT_FOUND)\b|permission denied|authentication failed|command not found|cannot find module|no space left|timed out|failed to (?:connect|download)/i;
const missingConfiguration = /(?:missing|unset|undefined|required|not (?:set|configured)).{0,50}\b(?:environment variable|configuration|credentials)\b|\benvironment variable\b.{0,80}(?:not (?:set|configured|defined)|missing|unset|required)/i;

function isEnvironmentFailure(output: string): boolean {
  return runtimeFailure.test(output) || missingConfiguration.test(output);
}

export function allowsAutomaticRepair(goal: GoalRecord): boolean {
  return goal.kind !== "rsi" && !goal.workflowBootstrap && !goal.humanStopped
    && goal.riskLevel === "low" && Boolean(goal.spec && goal.specHash && !goal.spec.manualApprovalTriggers.length);
}

export async function diagnoseRunFailure(
  store: StateStore, run: WorkflowRun, reason: string, allowRepair = false,
): Promise<FailureDiagnosis> {
  const ids = run.verificationEvidenceIds ?? [];
  const [records, effects] = await Promise.all([
    Promise.all(ids.map(id => store.read<EvidenceRecord>("evidence", id))),
    store.list<Effect>("effects"),
  ]);
  const evidence = records.filter((item): item is EvidenceRecord => Boolean(
    item && item.runId === run.id && item.goalId === run.goalId && item.observedSha === run.headSha,
  ));
  return diagnoseFailure({
    step: run.currentStep, reason, evidence, effects: effects.filter(effect => effect.goalId === run.goalId),
    allowRepair: allowRepair && evidence.length === ids.length,
  });
}

function diagnoseFailure(input: {
  step: string;
  reason: string;
  evidence: EvidenceRecord[];
  effects: Effect[];
  allowRepair?: boolean;
}): FailureDiagnosis {
  const { step, reason, evidence, effects } = input;
  const failures = evidence.filter(item => item.status === "failed" || item.required && item.status === "not_run");
  const findings = failures.filter(item => item.required || item.kind === "review").slice(0, 3);
  const summary = redact([reason, ...findings.map(item => {
    const detail = item.summary.split("\n").find(isEnvironmentFailure)
      ?? item.summary.split("\n").find(line => repositoryFailure.test(line));
    return `${item.label}: ${detail?.trim() || item.reason || item.summary}`.slice(0, 350);
  })].join("\n")).slice(0, 1600);
  const diagnosis: FailureDiagnosis = { summary, evidenceIds: findings.map(item => item.id), nextAction: "inspect-run" };
  if (effects.some(effect => effect.status === "pending" || effect.status === "unknown")) {
    return { ...diagnosis, nextAction: "reconcile-delivery" };
  }
  if (effects.some(effect => effect.kind === "push" && effect.status === "confirmed")) {
    return { ...diagnosis, nextAction: "retry-delivery" };
  }
  if (input.allowRepair && findings.length > 0 && failures.filter(item => item.required).every(item =>
    (item.kind === "review" && item.status === "not_run" && item.reason === "Required checks must pass before independent review")
    || (["command", "red", "break"].includes(item.kind) && item.status === "failed" && item.command?.length
      && Number.isInteger(item.exitCode) && item.exitCode! > 0 && item.exitCode! < 124
      && item.reason === `Command exited with ${item.exitCode}, expected 0`
      && repositoryFailure.test(item.summary) && !isEnvironmentFailure(item.summary))
  ) && failures.some(item => item.required && item.status === "failed" && item.kind !== "review")) {
    return { ...diagnosis, nextAction: "retry-implementation", repairCandidate: true };
  }
  if (step === "review" || failures.some(item => item.kind === "review" && item.status === "failed")) {
    return { ...diagnosis, nextAction: "review-findings" };
  }
  return step === "verify" ? { ...diagnosis, nextAction: "retry-verification" } : diagnosis;
}
