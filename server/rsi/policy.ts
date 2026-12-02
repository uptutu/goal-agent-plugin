import type { RsiOpportunity, RsiPolicy } from "../../shared/rsi-model";
import type { WorkspaceConfig } from "../../shared/workspace";
import { pathMatches } from "../delivery/github";

export type AutoExecutionInput = { workspace: WorkspaceConfig; opportunity: RsiOpportunity; policy: RsiPolicy; headSha: string; budgetRemaining: boolean; trustedCommands: string[][] };
export type AutoExecutionDecision = { allowed: true; reason: string } | { allowed: false; reason: string; requiresHuman: boolean };

const highRisk = /(^|\/)(auth|permission|payment|migration|production)(\/|$)|(^|\/)\.env($|\.)|secret|credential|private[_-]?key/i;

export function evaluateAutoExecution(input: AutoExecutionInput): AutoExecutionDecision {
  const { opportunity, policy } = input;
  const deny = (reason: string, requiresHuman = false): AutoExecutionDecision => ({ allowed: false, reason, requiresHuman });
  if (!policy.enabled) return deny("RSI auto execution is not enabled", true);
  if (input.workspace.automationMode !== "auto-low-risk") return deny("Automatic RSI implementation requires auto-low-risk mode", true);
  if (!input.budgetRemaining) return deny("Scan budget is exhausted");
  if (policy.maxAutoImplementationsPerCycle < 1) return deny("Automatic implementation is disabled by policy");
  if (!["triaged", "proposed", "approved"].includes(opportunity.status)) return deny("Opportunity is not ready for automatic execution");
  if (opportunity.type === "feature") return deny("Feature opportunities require product approval", true);
  if (!policy.allowedOpportunityTypes.includes(opportunity.type)) return deny("Opportunity type is not pre-authorized", true);
  if (opportunity.revalidationRequired) return deny("Opportunity baseline must be revalidated");
  if (opportunity.baselineSha && opportunity.baselineSha !== input.headSha) return deny("Opportunity baseline is stale");
  if (opportunity.risk !== "low") return deny("Only low-risk opportunities can auto-execute", true);
  if (opportunity.type === "logic" && !policy.allowLogicFixes) return deny("Logic fixes are not pre-authorized", true);
  if (opportunity.paths.some((path) => highRisk.test(path))) return deny("High-risk path detected", true);
  if (!policy.allowedPaths.length || opportunity.paths.some((path) => !policy.allowedPaths.some((rule) => pathMatches(path, rule)))) return deny("Paths are outside the pre-authorized boundary", true);
  if (opportunity.evidence.length === 0) return deny("Opportunity has no evidence");
  const objective = opportunity.acceptance.filter((item) => item.kind === "objective_gate" && item.required && (item.command?.length ?? 0) > 0);
  if (!objective.length) return deny("No required machine-verifiable acceptance gate", true);
  if (objective.some((item) => !input.trustedCommands.some((allowed) => JSON.stringify(allowed) === JSON.stringify(item.command)))) return deny("Acceptance command is not in the trusted verification profile", true);
  if (opportunity.type === "logic" && policy.requireRegressionTestForLogicFix && !opportunity.acceptance.some((item) => ["red", "break"].includes(item.kind))) return deny("Logic fix needs a regression or break check", true);
  return { allowed: true, reason: "Opportunity is inside the pre-authorized low-risk boundary" };
}
