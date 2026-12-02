import type { RsiAcceptanceCriterion, RsiOpportunity, RsiPolicy } from "../../shared/rsi-model";
import type { ProjectConfig } from "../../shared/project";
import { pathMatches } from "../delivery/github";

export type AutoExecutionInput = {
  workspace: ProjectConfig; opportunity: RsiOpportunity; policy: RsiPolicy; headSha: string; budgetRemaining: boolean; trustedCommands: string[][];
  completedDependencyIds?: ReadonlySet<string>;
};
export type AutoExecutionDecision = { allowed: true; reason: string } | { allowed: false; reason: string; requiresHuman: boolean };

const highRisk = /(^|\/)(auth|permission|payment|migration|production)(\/|$)|(^|\/)\.env($|\.)|secret|credential|private[_-]?key/i;

export function isRequiredRsiBehavioralCheck(criterion: RsiAcceptanceCriterion): boolean {
  return criterion.required && (criterion.kind === "red" || criterion.kind === "break");
}

export function hasRsiBaselineExpectation(criterion: RsiAcceptanceCriterion): criterion is RsiAcceptanceCriterion & {
  baselineExpectedExitCode: number; baselineExpectedOutput: string;
} {
  const { baselineExpectedExitCode, baselineExpectedOutput, expectedExitCode } = criterion;
  return typeof baselineExpectedExitCode === "number" && Number.isSafeInteger(baselineExpectedExitCode) && baselineExpectedExitCode > 0
    && typeof baselineExpectedOutput === "string" && baselineExpectedOutput.trim().length > 0 && expectedExitCode === 0;
}

export function evaluateAutoExecution(input: AutoExecutionInput): AutoExecutionDecision {
  const { opportunity, policy } = input;
  const deny = (reason: string, requiresHuman = false): AutoExecutionDecision => ({ allowed: false, reason, requiresHuman });
  if (!policy.enabled) return deny("RSI auto execution is not enabled", true);
  if (input.workspace.automationMode !== "auto-low-risk") return deny("Automatic RSI implementation requires auto-low-risk mode", true);
  if (!input.budgetRemaining) return deny("Scan budget is exhausted");
  if (policy.maxAutoImplementationsPerCycle < 1) return deny("Automatic implementation is disabled by policy");
  if (!["triaged", "proposed", "approved"].includes(opportunity.status)) return deny("Opportunity is not ready for automatic execution");
  if (opportunity.goalId) return deny("Opportunity is already linked to a Goal");
  if (opportunity.type === "feature") return deny("Feature opportunities require product approval", true);
  if (!policy.allowedOpportunityTypes.includes(opportunity.type)) return deny("Opportunity type is not pre-authorized", true);
  if (opportunity.revalidationRequired) return deny("Opportunity baseline must be revalidated");
  if (!opportunity.baselineSha?.trim() || !input.headSha?.trim()) return deny("Opportunity or current baseline SHA is missing");
  if (opportunity.baselineSha !== input.headSha) return deny("Opportunity baseline is stale");
  if (opportunity.dependencies.some((id) => !input.completedDependencyIds?.has(id))) return deny("Opportunity has unresolved dependencies");
  if (opportunity.risk !== "low") return deny("Only low-risk opportunities can auto-execute", true);
  if (opportunity.type === "logic" && !policy.allowLogicFixes) return deny("Logic fixes are not pre-authorized", true);
  if (!opportunity.paths.length || opportunity.paths.some((path) => !path.trim())) return deny("Opportunity needs a nonempty path boundary", true);
  if (opportunity.paths.some((path) => highRisk.test(path))) return deny("High-risk path detected", true);
  if (!policy.allowedPaths.length || opportunity.paths.some((path) => !policy.allowedPaths.some((rule) => pathMatches(path, rule)))) return deny("Paths are outside the pre-authorized boundary", true);
  if (opportunity.evidence.length === 0) return deny("Opportunity has no evidence");
  const ids = opportunity.acceptance.map((item) => item.id);
  if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length) return deny("Acceptance criteria need distinct, nonempty IDs", true);
  const requiredChecks = opportunity.acceptance.filter((item) => item.required && item.kind !== "independent_review");
  if (!requiredChecks.some((item) => item.kind === "objective_gate")) return deny("No required machine-verifiable acceptance gate", true);
  for (const { command } of requiredChecks) {
    if (!command?.[0]?.trim() || !input.trustedCommands.some((allowed) => allowed.length === command.length
      && command.every((argument, index) => argument === allowed[index]))) {
      return deny("Acceptance command is not in the trusted verification profile", true);
    }
  }
  const behavioralChecks = requiredChecks.filter(isRequiredRsiBehavioralCheck);
  if (behavioralChecks.some(item => !hasRsiBaselineExpectation(item))) {
    return deny("Required Red or Break checks need an expected nonzero baseline exit code, a baseline output substring, and a zero candidate exit code", true);
  }
  if (opportunity.type === "logic" && policy.requireRegressionTestForLogicFix && !behavioralChecks.length) {
    return deny("Logic fix needs a required regression or break check", true);
  }
  return { allowed: true, reason: "Opportunity is inside the pre-authorized low-risk boundary" };
}
