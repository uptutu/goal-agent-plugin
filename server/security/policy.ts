import type { EvidenceRecord, GoalRecord } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { pathMatches } from "../delivery/github";

export type RiskAssessment = { level: "low" | "medium" | "high"; reasons: string[] };
export type MergeGateInput = {
  workspace: ProjectConfig; goal: GoalRecord; changedPaths: string[]; evidence: EvidenceRecord[];
  reviewedSha: string; remoteHeadSha: string; vetoWindowEnded: boolean; humanStopped: boolean;
};
export type MergeDecision = { allowed: true; reason: string } | { allowed: false; reason: string; requiresHuman: boolean };

const highRisk = [/(^|\/)auth(\/|$)/i, /permission/i, /payment/i, /migration/i, /production/i, /(^|\/)\.env($|\.)/i, /secret|credential|private[_-]?key/i];

export function classifyRisk(goal: GoalRecord, changedPaths: string[]): RiskAssessment {
  const reasons: string[] = [];
  for (const path of changedPaths) {
    if (goal.boundaries.forbidPaths.some((rule) => pathMatches(path, rule))) reasons.push(`Forbidden path: ${path}`);
    if (highRisk.some((rule) => rule.test(path))) reasons.push(`High-risk path: ${path}`);
  }
  if (goal.spec?.manualApprovalTriggers.length) reasons.push("Specification requires manual approval");
  return { level: reasons.length ? "high" : goal.riskLevel, reasons };
}

export function evaluateMerge(input: MergeGateInput): MergeDecision {
  const risk = classifyRisk(input.goal, input.changedPaths);
  const deny = (reason: string, requiresHuman = false): MergeDecision => ({ allowed: false, reason, requiresHuman });
  if (input.workspace.automationMode === "observe") return deny("Observe mode does not create code changes");
  if (input.humanStopped || input.goal.humanStopped) return deny("Stopped by a person", true);
  if (risk.level !== "low") return deny(risk.reasons.join("; ") || "High-risk change", true);
  if (input.goal.status !== "approved" && input.goal.status !== "pr-open" && input.goal.status !== "merging") return deny("Goal is not confirmed", true);
  if (input.reviewedSha !== input.remoteHeadSha) return deny("HEAD changed since review");
  if (input.evidence.some((item) => item.required && item.status !== "passed")) return deny("Required verification is failed or not_run");
  if (!hasRequiredEvidence(input.goal, input.evidence, input.reviewedSha)) return deny("Required acceptance evidence of this HEAD is missing");
  if (!input.evidence.some((item) => item.kind === "review" && item.status === "passed" && item.observedSha === input.reviewedSha)) return deny("Independent review of this HEAD is missing");
  if (!input.vetoWindowEnded) return deny("Human veto window has not ended");
  if (input.workspace.automationMode !== "auto-low-risk") return deny("Propose mode requires a person to merge", true);
  return { allowed: true, reason: "Low-risk change passed all gates" };
}

export function hasRequiredEvidence(goal: GoalRecord, evidence: EvidenceRecord[], sha: string): boolean {
  const criteria = goal.spec?.acceptanceCriteria ?? goal.acceptance;
  if (new Set(criteria.map(criterion => criterion.id)).size !== criteria.length) return false;
  return criteria.filter(criterion => criterion.required).every(criterion => {
    const kind = criterion.kind === "independent_review" ? "review" : criterion.kind === "objective_gate" ? "command" : criterion.kind;
    return evidence.some(item => item.goalId === goal.id && item.observedSha === sha && item.status === "passed" && item.kind === kind && item.criterionId === criterion.id);
  });
}

export function assertAllowedPaths(goal: GoalRecord, paths: string[]): void {
  const risk = classifyRisk(goal, paths);
  if (risk.reasons.some((reason) => reason.startsWith("Forbidden"))) throw new DomainError("BOUNDARY_VIOLATION", risk.reasons.join("; "));
  if (paths.some((path) => goal.boundaries.allowPaths.length > 0 && !goal.boundaries.allowPaths.some((rule) => pathMatches(path, rule)))) throw new DomainError("BOUNDARY_VIOLATION", "Diff exceeds allowed paths");
}
