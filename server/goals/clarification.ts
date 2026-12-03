import { ClarificationQuestionnaireSchema, GoalSpecSchema, type ClarificationAnswer, type ClarificationQuestionnaire, type GoalRecord, type GoalSpec } from "../../shared/model";
import { truncateGoalTitle } from "../../shared/goal-title";
import { DomainError } from "../errors";
import { PROJECT_WORKFLOW_CONTRACT } from "../prompts/workflow";
import { workflowBootstrapSpec } from "../projects/workflow";

export type ClarificationResponse = { kind: "questionnaire"; questionnaire: ClarificationQuestionnaire } | { kind: "questions"; questions: string[] } | { kind: "proposal"; summary?: string; restatement: string; spec: GoalSpec; assumptions: string[] };
export type WorkflowPlan = { steps: Array<{ id: string; title: string; outcome: string; dependsOn: string[]; acceptanceIds: string[]; stopCondition: string }> };

/**
 * The summary rule the agent is asked to follow, and the rule the parser enforces: a specific
 * semantic title in the user's language, at most 35 Unicode characters, never padded.
 */
const SUMMARY_RULE = "The summary is a specific semantic title of the outcome in the user's own language, at most 35 Unicode characters, with no filler and no padding.";

/**
 * The shape of a proposal's `spec`, stated for the agent.
 *
 * The parser is strict: a proposal that misses a field name, or that puts a wrong enumeration in
 * an acceptance criterion, is refused and the Goal is blocked. The agent therefore needs the
 * exact contract, and it needs it on both clarification paths — the first one and the
 * understanding one — because both can return the proposal.
 */
const SPEC_PROTOCOL = [
  "spec.title, spec.problem and spec.desiredOutcome are non-empty strings.",
  "spec.nonGoals, spec.users, spec.constraints, spec.allowedPaths, spec.forbiddenPaths, spec.requiredEvidence and spec.manualApprovalTriggers are arrays of strings; use [] when there is nothing to list.",
  "spec.acceptanceCriteria is an array with at least one criterion. Every criterion is an object with id (a unique non-empty string), description (a non-empty string), kind (objective_gate|red|break|independent_review|real_use), command (an array of strings, [] when there is no command), expectedExitCode (a number), requiredArtifacts (an array of strings), appliesToPaths (an array of strings) and required (a boolean).",
].join("\n");

/**
 * The shape of a questionnaire, stated for the agent.
 *
 * The parser checks the option fields and the option count per question kind, so the prompt says
 * both: `benefits`, `costs` and `risks` are one string each, and a text question still carries
 * exactly two illustrative options.
 */
const QUESTIONNAIRE_PROTOCOL = [
  "Return {\"kind\":\"questionnaire\",\"questionnaire\":{\"schemaVersion\":1,\"questions\":[…]}}. The questions array holds 1 to 12 questions ordered by dependency.",
  "Every question is an object with id (a unique non-empty string), title, firstPrinciples, decisionImpact and recommendationReason (non-empty strings), kind (single|multiple|text), reversibility (easy|moderate|hard), required (a boolean), recommendedOptionId (null, or the id of one of the question's own options) and options.",
  "A choice question (kind single or multiple) needs at least two options; a text question needs exactly two illustrative options.",
  "Every option is an object with id (a unique non-empty string), label, benefits, costs and risks. benefits, costs and risks are one non-empty string each — never an array, never a list of points.",
].join("\n");

/** A minimal, valid proposal. The agent copies the shape, not the content. */
const PROPOSAL_EXAMPLE = '{"kind":"proposal","summary":"导出月度账本 CSV","restatement":"The ledger can be downloaded as a CSV file","spec":{"title":"Export the ledger as CSV","problem":"The ledger can only be read in the app","desiredOutcome":"A monthly CSV export of the ledger","nonGoals":[],"users":[],"constraints":[],"acceptanceCriteria":[{"id":"ac1","description":"The downloaded CSV contains every ledger entry for the selected month and excludes entries from other months.","kind":"objective_gate","command":["npm","test"],"expectedExitCode":0,"requiredArtifacts":[],"appliesToPaths":[],"required":true}],"allowedPaths":[],"forbiddenPaths":[],"requiredEvidence":[],"manualApprovalTriggers":[]},"assumptions":[]}';

/** A minimal, valid option. */
const OPTION_EXAMPLE = '{"id":"local","label":"Run it locally","benefits":"Fast feedback","costs":"No remote access","risks":"Limited evidence"}';

export function buildClarificationPrompt(goal: GoalRecord, projectContext: string): string {
  return [
    PROJECT_WORKFLOW_CONTRACT,
    `Goal: ${goal.rawInput}`,
    `Context: ${projectContext}`,
    `Answers: ${JSON.stringify(goal.clarificationAnswers ?? [])}`,
    "Answer with exactly one JSON object and nothing else. It is either a questionnaire or a proposal.",
    "A questionnaire collects the decisions that change implementation, cost, risk or acceptance. Produce the entire questionnaire in one response so the user answers every question before calling you again. Derive every question from first principles: the desired outcome, constraints, user value and observable acceptance facts. Never ask about facts discoverable from code, docs or Git history. Compare the options, explain the recommendation and what evidence would change it, and set recommendedOptionId to null with a reason when the evidence is insufficient. Never invent a recommendation. Allow custom answers in the UI. Only skip questions that do not affect the core outcome.",
    QUESTIONNAIRE_PROTOCOL,
    `Example option: ${OPTION_EXAMPLE}`,
    "A proposal states the final understanding. Use it only when the goal and the answers already fully determine the implementation.",
    SPEC_PROTOCOL,
    SUMMARY_RULE,
    `Example proposal: ${PROPOSAL_EXAMPLE}`,
    "If project workflow files are missing, the proposal may initialize them as a separate maintenance Goal first. To use that contract, set workflowBootstrap to true and use the canonical specification below exactly; do not mix feature work into that Goal.",
    `Canonical workflow bootstrap proposal: ${JSON.stringify({ kind: "proposal", summary: "Initialize project agent workflow", restatement: "Initialize missing project workflow files from repository evidence without overwriting existing decisions", spec: workflowBootstrapSpec(), assumptions: [] })}`,
    "Do not implement anything.",
  ].join("\n");
}

export function buildUnderstandingPrompt(goal: GoalRecord, questionnaire: ClarificationQuestionnaire): string {
  return [
    "Use the original goal and this complete questionnaire response to produce the final goal understanding in one response.",
    `Goal: ${goal.rawInput}`,
    `Questionnaire: ${JSON.stringify(questionnaire)}`,
    `Answers: ${JSON.stringify(goal.questionnaireAnswers)}`,
    PROJECT_WORKFLOW_CONTRACT,
    "Answer with exactly one JSON object and nothing else.",
    SPEC_PROTOCOL,
    SUMMARY_RULE,
    `Example proposal: ${PROPOSAL_EXAMPLE}`,
    "If project workflow files are missing, the proposal may initialize them as a separate maintenance Goal first. To use that contract, set workflowBootstrap to true and use the canonical specification below exactly; do not mix feature work into that Goal.",
    `Canonical workflow bootstrap proposal: ${JSON.stringify({ kind: "proposal", summary: "Initialize project agent workflow", restatement: "Initialize missing project workflow files from repository evidence without overwriting existing decisions", spec: workflowBootstrapSpec(), assumptions: [] })}`,
    "Restate the desired outcome, scope and observable result in the user's language. Include every unresolved assumption explicitly; never invent user decisions. Do not ask more questions and do not implement anything.",
  ].join("\n");
}

function parseJson(text: string): unknown {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(stripped); } catch { throw new DomainError("INVALID_SPEC", "Expected a structured JSON response"); }
}

/**
 * A compact, safe description of what an answer got wrong.
 *
 * The raw validation message is a JSON dump of every issue. It holds no model value, but it is
 * long and unreadable in a Goal record, so the issues are reduced to their path and their
 * message. The path is built from the schema's own keys and array indexes, never from the
 * model's text.
 */
const SAFE_SCHEMA_PATHS = new Set([
  "title", "problem", "desiredOutcome", "nonGoals", "users", "constraints", "acceptanceCriteria",
  "id", "description", "kind", "command", "expectedExitCode", "baselineExpectedExitCode",
  "baselineExpectedOutput", "requiredArtifacts", "appliesToPaths", "required", "allowedPaths",
  "forbiddenPaths", "requiredEvidence", "manualApprovalTriggers", "schemaVersion", "questions",
  "firstPrinciples", "decisionImpact", "options", "label", "benefits", "costs", "risks",
  "recommendedOptionId", "recommendationReason", "reversibility",
]);

function safeIssuePath(path: ReadonlyArray<PropertyKey>, root: "spec" | "questionnaire"): string {
  const segments = path.map((part) => typeof part === "number"
    ? `[${part}]`
    : SAFE_SCHEMA_PATHS.has(String(part)) ? String(part) : "field");
  return [root, ...segments].reduce((result, part) => part.startsWith("[") ? `${result}${part}` : result ? `${result}.${part}` : part, "");
}

function issueCategory(issue: { code?: string; expected?: unknown }): string {
  if (issue.code === "invalid_type") {
    const type = ["string", "array", "object", "number", "boolean"].includes(String(issue.expected))
      ? String(issue.expected)
      : "value";
    return `expected ${type}`;
  }
  if (issue.code === "too_small") return "missing or empty value";
  if (issue.code === "invalid_value") return "unsupported value";
  return "invalid value";
}

function describeIssues(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; code?: string; expected?: unknown }> }, root: "spec" | "questionnaire"): string {
  return error.issues
    .slice(0, 20)
    .map((issue) => `${safeIssuePath(issue.path, root)}: ${issueCategory(issue)}`)
    .join("; ");
}

/**
 * A single schema-only correction instruction. It carries no model output, raw issue messages,
 * provider error text, or user-supplied field values.
 */
export function buildClarificationCorrectionPrompt(prompt: string, error: unknown, allowMalformedJson = false): string | null {
  if (!(error instanceof DomainError) || error.code !== "INVALID_SPEC") return null;
  const schemaMismatch = error.message.startsWith("Proposal spec is invalid:") ||
    error.message.startsWith("Proposal is invalid:") ||
    error.message === "Proposal spec has no acceptance criteria";
  const malformedUnderstanding = allowMalformedJson && error.message === "Expected a structured JSON response";
  if (!schemaMismatch && !malformedUnderstanding) return null;
  return [
    prompt,
    "Your previous response did not match the required proposal schema. Regenerate the complete response as one JSON object.",
    `Schema issues: ${error.message}`,
    "Use only the fields and values already supported by the goal and answers. Do not invent acceptance criteria, decisions, constraints, or user intent. Preserve unresolved details as assumptions.",
  ].join("\n");
}

export function parseClarificationResponse(text: string): ClarificationResponse {
  const value = parseJson(text) as Record<string, unknown>;
  if (value.kind === "questionnaire") {
    const parsed = ClarificationQuestionnaireSchema.safeParse(value.questionnaire);
    if (!parsed.success) throw new DomainError("INVALID_QUESTIONNAIRE", `Invalid questionnaire: ${describeIssues(parsed.error, "questionnaire")}`);
    const ids = new Set<string>();
    for (const [questionIndex, question] of parsed.data.questions.entries()) {
      if (ids.has(question.id)) throw new DomainError("INVALID_QUESTIONNAIRE", `questionnaire.questions[${questionIndex}].id: duplicate value`);
      ids.add(question.id);
      const optionIds = new Set(question.options.map((option) => option.id));
      if (optionIds.size !== question.options.length) throw new DomainError("INVALID_QUESTIONNAIRE", `questionnaire.questions[${questionIndex}].options: duplicate id`);
      if (question.kind === "text" && question.options.length !== 2) throw new DomainError("INVALID_QUESTIONNAIRE", `questionnaire.questions[${questionIndex}].options: expected exactly two illustrative options`);
      if (question.kind !== "text" && question.options.length < 2) throw new DomainError("INVALID_QUESTIONNAIRE", `questionnaire.questions[${questionIndex}].options: expected at least two options`);
    }
    return { kind: "questionnaire", questionnaire: parsed.data };
  }
  if (value.kind === "questions") {
    const questions = (value as { questions: unknown[] }).questions;
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > 5 || questions.some((q) => typeof q !== "string" || !q.trim())) throw new DomainError("INVALID_SPEC", "Questions must contain 1–5 non-empty strings");
    return { kind: "questions", questions: questions as string[] };
  }
  if (value.kind !== "proposal") throw new DomainError("INVALID_SPEC", "Unknown structured response kind");
  if (value.workflowBootstrap === true) {
    const issues: string[] = [];
    if (typeof value.restatement !== "string" || !value.restatement.trim()) issues.push("proposal.restatement: missing or empty value");
    if (!Array.isArray(value.assumptions) || value.assumptions.some((item) => typeof item !== "string" || !item.trim())) issues.push("proposal.assumptions: expected non-empty strings");
    const expected = workflowBootstrapSpec();
    if (JSON.stringify(value.spec) !== JSON.stringify(expected)) issues.push("proposal.spec: workflow bootstrap specification must preserve the canonical scope and review contract");
    if (issues.length) throw new DomainError("INVALID_SPEC", `Proposal is invalid: ${issues.join("; ")}`);
    const summary = typeof value.summary === "string" && value.summary.trim() ? truncateGoalTitle(value.summary) : undefined;
    return { kind: "proposal", summary, restatement: value.restatement as string, spec: expected, assumptions: value.assumptions as string[] };
  }
  const parsed = GoalSpecSchema.safeParse(value.spec);
  if (!parsed.success) throw new DomainError("INVALID_SPEC", `Proposal spec is invalid: ${describeIssues(parsed.error, "spec")}`);
  if (parsed.data.acceptanceCriteria.length === 0) throw new DomainError("INVALID_SPEC", "Proposal spec has no acceptance criteria");
  const acceptanceIds = new Set<string>();
  for (const [criterionIndex, criterion] of parsed.data.acceptanceCriteria.entries()) {
    if (acceptanceIds.has(criterion.id)) throw new DomainError("INVALID_SPEC", `Proposal spec is invalid: spec.acceptanceCriteria[${criterionIndex}].id: duplicate value`);
    acceptanceIds.add(criterion.id);
  }
  const responseIssues: string[] = [];
  if (typeof value.restatement !== "string") responseIssues.push("proposal.restatement: expected string");
  else if (!value.restatement.trim()) responseIssues.push("proposal.restatement: missing or empty value");
  if (!Array.isArray(value.assumptions)) responseIssues.push("proposal.assumptions: expected array");
  else value.assumptions.forEach((assumption, index) => {
    if (typeof assumption !== "string") responseIssues.push(`proposal.assumptions[${index}]: expected string`);
    else if (!assumption.trim()) responseIssues.push(`proposal.assumptions[${index}]: missing or empty value`);
  });
  if (responseIssues.length) throw new DomainError("INVALID_SPEC", `Proposal is invalid: ${responseIssues.join("; ")}`);
  // The summary is optional: an agent that predates it still produces a usable proposal.
  const summary = typeof value.summary === "string" && value.summary.trim() ? truncateGoalTitle(value.summary) : undefined;
  return { kind: "proposal", summary, restatement: value.restatement as string, spec: parsed.data, assumptions: value.assumptions as string[] };
}

export function validateQuestionnaireAnswers(questionnaire: ClarificationQuestionnaire, answers: ClarificationAnswer[]): void {
  const questions = new Map(questionnaire.questions.map((question) => [question.id, question]));
  const answered = new Set<string>();
  for (const answer of answers) {
    const question = questions.get(answer.questionId);
    if (!question || answered.has(answer.questionId)) throw new DomainError("INVALID_ANSWERS", `Unknown or duplicate question: ${answer.questionId}`);
    answered.add(answer.questionId);
    const optionIds = new Set(question.options.map((option) => option.id));
    if (answer.selectedOptionIds.some((id) => !optionIds.has(id))) throw new DomainError("INVALID_ANSWERS", `Unknown option for question ${answer.questionId}`);
    if (answer.skipped && question.required) throw new DomainError("INVALID_ANSWERS", `Required question cannot be skipped: ${answer.questionId}`);
    if (!answer.skipped && question.kind !== "text" && !answer.selectedOptionIds.length && !answer.customResponse.trim()) throw new DomainError("INVALID_ANSWERS", `Question needs an option or custom answer: ${answer.questionId}`);
    if (!answer.skipped && question.kind !== "text" && answer.selectedOptionIds.length > 1 && question.kind === "single") throw new DomainError("INVALID_ANSWERS", `Single-choice question has multiple selections: ${answer.questionId}`);
    if (!answer.skipped && question.kind === "text" && !answer.customResponse.trim()) throw new DomainError("INVALID_ANSWERS", `Text question needs a custom answer: ${answer.questionId}`);
  }
  const missing = questionnaire.questions.filter((question) => question.required && !answered.has(question.id));
  if (missing.length) throw new DomainError("INVALID_ANSWERS", `Missing required answers: ${missing.map((question) => question.id).join(", ")}`);
}

export function buildPlanningPrompt(goal: GoalRecord): string {
  return `${PROJECT_WORKFLOW_CONTRACT}\nPlan the smallest independently verifiable vertical slices for ${goal.id}. Return JSON {steps:[{id,title,outcome,dependsOn,acceptanceIds,stopCondition}]}. Use existing dependencies and acceptance IDs. Spec: ${JSON.stringify(goal.spec)}`;
}

export function parsePlanningResponse(text: string): WorkflowPlan {
  const value = parseJson(text) as { steps?: Array<Record<string, unknown>> };
  if (!value.steps?.length) throw new DomainError("INVALID_SPEC", "Workflow needs at least one step");
  const ids = new Set<string>();
  for (const step of value.steps) {
    if (typeof step.id !== "string" || !step.id || ids.has(step.id)) throw new DomainError("INVALID_SPEC", "Step IDs must be unique non-empty strings");
    ids.add(step.id);
  }
  for (const step of value.steps) {
    if (!Array.isArray(step.dependsOn) || !Array.isArray(step.acceptanceIds) || step.dependsOn.some((id) => !ids.has(String(id))) || step.acceptanceIds.length === 0) throw new DomainError("INVALID_SPEC", "Workflow has a missing dependency or acceptance reference");
    if (["title", "outcome", "stopCondition"].some((key) => typeof step[key] !== "string" || !step[key])) throw new DomainError("INVALID_SPEC", "Workflow step fields are required");
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new DomainError("INVALID_SPEC", "Workflow dependency cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of value.steps!.find((step) => step.id === id)!.dependsOn as string[]) visit(dep);
    visiting.delete(id); visited.add(id);
  };
  ids.forEach(visit);
  return { steps: value.steps as WorkflowPlan["steps"] };
}
