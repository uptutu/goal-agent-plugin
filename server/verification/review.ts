import type { AcceptanceCriterion, GoalRecord, WorkflowRun } from "../../shared/model";
import { PROJECT_WORKFLOW_CONTRACT } from "../prompts/workflow";
import { workflowBootstrapIncludesBranches } from "../projects/workflow";

export const REVIEW_VERDICTS = ["PASS", "FAIL", "BLOCKED"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export type ReviewCriterionStatus = "passed" | "failed" | "blocked";
export type ReviewCriterionResult = { id: string; status: ReviewCriterionStatus; evidence: string };
export type ReviewOutput = { verdict: ReviewVerdict; criteria: ReviewCriterionResult[] };

export type ReviewParse = { ok: true; output: ReviewOutput } | { ok: false; reason: string };
export type ReviewEvaluation = {
  reportedVerdict?: ReviewVerdict;
  effectiveVerdict: ReviewVerdict;
  results: Map<string, { status: ReviewCriterionStatus; evidence: string; reason?: string }>;
  reason?: string;
};

const VERDICT_LINE = /^(PASS|FAIL|BLOCKED)$/;
const CRITERION_STATUSES: ReviewCriterionStatus[] = ["passed", "failed", "blocked"];
const VERDICT_SEVERITY: Record<ReviewVerdict, number> = { PASS: 0, BLOCKED: 1, FAIL: 2 };

function worstVerdict(left: ReviewVerdict, right: ReviewVerdict): ReviewVerdict {
  return VERDICT_SEVERITY[left] >= VERDICT_SEVERITY[right] ? left : right;
}

/**
 * Parses the independent-review output contract: a first-line verdict of PASS, FAIL or
 * BLOCKED followed by a JSON object carrying one result per reported criterion id.
 */
export function parseReviewOutput(raw: string): ReviewParse {
  const [firstLine, ...reportLines] = raw.trim().split(/\r?\n/);
  if (!firstLine) return { ok: false, reason: "Independent review returned no output" };
  const verdictMatch = firstLine.trim().match(VERDICT_LINE);
  if (!verdictMatch) return { ok: false, reason: `Independent review did not start with PASS, FAIL or BLOCKED: ${firstLine.slice(0, 120)}` };
  const verdict = verdictMatch[1].toUpperCase() as ReviewVerdict;
  const jsonText = reportLines.join("\n").trim();
  if (!jsonText) return { ok: false, reason: "Independent review did not contain a JSON criteria report" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    return { ok: false, reason: `Independent review JSON is invalid: ${String(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Independent review JSON must be an object" };
  }
  const criteria = (parsed as { criteria?: unknown }).criteria;
  if (!Array.isArray(criteria)) return { ok: false, reason: "Independent review JSON is missing a criteria array" };
  const results: ReviewCriterionResult[] = [];
  const seen = new Set<string>();
  for (const entry of criteria) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, reason: "Independent review JSON contains a malformed criterion entry" };
    }
    const { id, status, evidence } = entry as { id?: unknown; status?: unknown; evidence?: unknown };
    if (typeof id !== "string" || !id.trim()) return { ok: false, reason: "Independent review JSON contains a criterion without an id" };
    const normalizedId = id.trim();
    if (seen.has(normalizedId)) return { ok: false, reason: `Independent review reported criterion ${normalizedId} twice` };
    seen.add(normalizedId);
    if (typeof status !== "string" || !CRITERION_STATUSES.includes(status as ReviewCriterionStatus)) {
      return { ok: false, reason: `Independent review reported an invalid status for criterion ${normalizedId}` };
    }
    if (typeof evidence !== "string" || !evidence.trim()) {
      return { ok: false, reason: `Independent review reported no evidence for criterion ${normalizedId}` };
    }
    results.push({ id: normalizedId, status: status as ReviewCriterionStatus, evidence: evidence.trim() });
  }
  return { ok: true, output: { verdict, criteria: results } };
}

/**
 * Maps a parsed review onto the criteria of one goal. Ids that do not belong to the
 * criteria under review — a review that answers a different goal — invalidate the whole
 * report, and the verdict may only tighten a criterion, never loosen it.
 */
export function evaluateReview(raw: string, criteria: AcceptanceCriterion[]): ReviewEvaluation {
  const expected = new Set(criteria.map((criterion) => criterion.id));
  const parsed = parseReviewOutput(raw);
  if (!parsed.ok) {
    const results = new Map<string, { status: ReviewCriterionStatus; evidence: string; reason?: string }>();
    for (const criterion of criteria) {
      results.set(criterion.id, { status: "failed", evidence: "", reason: parsed.reason });
    }
    return { effectiveVerdict: "FAIL", results, reason: parsed.reason };
  }
  const unknown = parsed.output.criteria.filter((item) => !expected.has(item.id));
  if (unknown.length) {
    const reason = `Independent review reported criteria that do not belong to this goal: ${unknown.map((item) => item.id).join(", ")}`;
    const results = new Map<string, { status: ReviewCriterionStatus; evidence: string; reason?: string }>();
    for (const criterion of criteria) {
      results.set(criterion.id, { status: "failed", evidence: "", reason });
    }
    return { reportedVerdict: parsed.output.verdict, effectiveVerdict: "FAIL", results, reason };
  }
  const reported = new Map(parsed.output.criteria.map((item) => [item.id, item] as const));
  const results = new Map<string, { status: ReviewCriterionStatus; evidence: string; reason?: string }>();
  for (const criterion of criteria) {
    const item = reported.get(criterion.id);
    if (!item) {
      results.set(criterion.id, { status: "blocked", evidence: "", reason: `Independent review did not report criterion ${criterion.id}` });
      continue;
    }
    let status = item.status;
    if (parsed.output.verdict === "FAIL" && status !== "failed") {
      status = "failed";
    } else if (parsed.output.verdict === "BLOCKED" && status !== "failed") {
      status = "blocked";
    }
    results.set(criterion.id, { status, evidence: item.evidence });
  }
  const derived: ReviewVerdict = [...results.values()].some((item) => item.status === "failed")
    ? "FAIL"
    : [...results.values()].some((item) => item.status === "blocked")
      ? "BLOCKED"
      : "PASS";
  return { reportedVerdict: parsed.output.verdict, effectiveVerdict: worstVerdict(parsed.output.verdict, derived), results };
}

/**
 * Normalises the review output of the reviewer into the contract the pipeline worker enforces:
 * the first line carries the effective verdict, and the JSON report carries one result per
 * criterion of this goal. A review that did not answer every required criterion, or that
 * contradicted its own results, can never come back as PASS.
 */
export function enforceReviewOutput(raw: string, criteria: AcceptanceCriterion[]): string {
  const evaluation = evaluateReview(raw, criteria);
  const entries = criteria.map((criterion) => {
    const result = evaluation.results.get(criterion.id);
    return {
      id: criterion.id,
      status: result?.status ?? "blocked",
      evidence: result?.evidence || result?.reason || evaluation.reason || "The reviewer did not answer this criterion",
    };
  });
  return `${evaluation.effectiveVerdict}\n${JSON.stringify({ criteria: entries })}`;
}

export function reviewCriteria(goal: GoalRecord): AcceptanceCriterion[] {
  if (goal.acceptance.length) return goal.acceptance;
  return goal.spec?.acceptanceCriteria ?? [];
}

function describeCriterion(criterion: AcceptanceCriterion): string {
  const lines = [`- ${criterion.id} [${criterion.kind}${criterion.required ? ", required" : ", optional"}] ${criterion.description}`];
  if (criterion.command?.length) lines.push(`  - Command: ${criterion.command.join(" ")} (expected exit code ${criterion.expectedExitCode})`);
  if (criterion.requiredArtifacts.length) lines.push(`  - Required artifacts: ${criterion.requiredArtifacts.join(", ")}`);
  if (criterion.appliesToPaths.length) lines.push(`  - Applies to paths: ${criterion.appliesToPaths.join(", ")}`);
  return lines.join("\n");
}

/**
 * Builds the independent-review prompt. It carries the confirmed specification, every
 * acceptance criterion id, the base and head SHA of the reviewed change, and the exact
 * output contract the pipeline worker enforces.
 */
export function buildIndependentReviewPrompt(input: { goal: GoalRecord; run: WorkflowRun; criteria?: AcceptanceCriterion[]; cwd?: string }): string {
  const { goal, run } = input;
  const criteria = input.criteria ?? reviewCriteria(goal);
  const independent = criteria.filter((criterion) => criterion.kind === "independent_review");
  const spec = goal.spec;
  const lines: string[] = [];
  lines.push(`You are the independent reviewer for goal ${goal.id}${spec?.title ? ` (${spec.title})` : ""}.`);
  lines.push("This is a read-only review. Do not modify, create or delete any file, and do not commit.");
  lines.push(PROJECT_WORKFLOW_CONTRACT);
  if (goal.workflowBootstrap) {
    lines.push("This change initializes project workflow files. Verify that existing content was preserved, each new rule is supported by repository evidence, no product files changed, and LESSONS.md names the recorded base HEAD without invented lessons.");
    lines.push(workflowBootstrapIncludesBranches(goal)
      ? "Verify local main (stable) and dev (development) exist, goal/<id> isolates execution, existing local refs were not moved, and AGENTS.md records actual branches, delivery baseline and initial worktree SHA. Confirm only a missing minimal branch convention was appended when consistent with existing decisions, and existing Goal/execution baselines were not rebound. Do not create refs during review."
      : "This is a legacy file-only initialization Goal. Review its original confirmed scope; branch creation and new routing conventions require a newly confirmed specification or maintenance Goal. Do not create refs during review.");
    if (workflowBootstrapIncludesBranches(goal)) lines.push("The host may append one unique branch-initialization receipt to the root routing file, preserving all existing content. Review its before/after main/dev refs, frozen delivery baseline and initial worktree SHA even when this receipt is the only diff. A receipt proves initialization intent, not a merge. Report BLOCKED for a missing or conflicting receipt when refs were initialized.");
  }
  lines.push("");
  if (spec) {
    lines.push("Confirmed specification");
    lines.push(`- Title: ${spec.title}`);
    lines.push(`- Problem: ${spec.problem}`);
    lines.push(`- Desired outcome: ${spec.desiredOutcome}`);
    if (spec.nonGoals.length) lines.push(`- Non-goals: ${spec.nonGoals.join("; ")}`);
    if (spec.constraints.length) lines.push(`- Constraints: ${spec.constraints.join("; ")}`);
    if (spec.allowedPaths.length) lines.push(`- Allowed paths: ${spec.allowedPaths.join(", ")}`);
    if (spec.forbiddenPaths.length) lines.push(`- Forbidden paths: ${spec.forbiddenPaths.join(", ")}`);
  } else {
    lines.push("Confirmed specification");
    lines.push("- No confirmed specification is recorded for this goal. Report BLOCKED and say that the specification is missing.");
  }
  lines.push("");
  lines.push("Reviewed change");
  lines.push(`- Base SHA: ${run.baseSha ?? "not recorded"}`);
  lines.push(`- Delivery baseline: ${run.baseBranch ?? "not recorded"}`);
  lines.push(`- Head SHA: ${run.headSha ?? "not recorded"}`);
  lines.push(`- Worktree: ${input.cwd ?? "the current worktree"}`);
  lines.push(`- Inspect the change with: git diff ${run.baseSha ?? "HEAD~1"}..${run.headSha ?? "HEAD"} and read files at ${run.headSha ?? "HEAD"}.`);
  lines.push("");
  lines.push("Acceptance criteria");
  if (criteria.length) {
    for (const criterion of criteria) lines.push(describeCriterion(criterion));
  } else {
    lines.push("- No acceptance criterion is recorded for this goal.");
  }
  lines.push("");
  lines.push(`Report these criterion ids individually: ${independent.length ? independent.map((criterion) => criterion.id).join(", ") : "none"}`);
  lines.push("");
  lines.push("Output format (follow exactly)");
  lines.push("Line 1 must be exactly one of PASS, FAIL or BLOCKED — your overall verdict for this goal's acceptance.");
  lines.push("After that line output one JSON object and nothing else:");
  lines.push('{"criteria":[{"id":"<criterion id>","status":"passed|failed|blocked","evidence":"<what you observed, with the file, line or command output>"}]}');
  lines.push("Rules:");
  lines.push("- Put nothing before the verdict line, and output the JSON object after it.");
  lines.push("- Report one entry for every id listed under \"Report these criterion ids individually\", and no other id.");
  lines.push("- status must be exactly passed, failed or blocked. Use blocked when you could not determine the answer.");
  lines.push("- evidence must be a non-empty string naming what you actually observed.");
  lines.push("- Use FAIL when a reported criterion failed, BLOCKED when you could not decide, and PASS only when every reported criterion passed.");
  return lines.join("\n");
}
