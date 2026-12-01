import { ClarificationQuestionnaireSchema, GoalSpecSchema, type ClarificationAnswer, type ClarificationQuestionnaire, type GoalRecord, type GoalSpec } from "../../shared/model";
import { DomainError } from "../errors";

export type ClarificationResponse = { kind: "questionnaire"; questionnaire: ClarificationQuestionnaire } | { kind: "questions"; questions: string[] } | { kind: "proposal"; restatement: string; spec: GoalSpec; assumptions: string[] };
export type WorkflowPlan = { steps: Array<{ id: string; title: string; outcome: string; dependsOn: string[]; acceptanceIds: string[]; stopCondition: string }> };

export function buildClarificationPrompt(goal: GoalRecord, projectContext: string): string {
  return `Read AGENTS.md, LESSONS.md and docs/code-standards.md before responding.\nGoal: ${goal.rawInput}\nContext: ${projectContext}\nAnswers: ${JSON.stringify(goal.clarificationAnswers ?? [])}\nProduce the entire questionnaire in one response so the user answers every question before calling you again. Ask only decisions that change implementation, cost, risk or acceptance. Derive every question from first principles: the desired outcome, constraints, user value and observable acceptance facts. Never ask about facts discoverable from code, docs or Git history.\nReturn JSON {kind:"questionnaire",questionnaire:{schemaVersion:1,questions:[...]}} with at most 12 questions ordered by dependency. Each question needs id,title,firstPrinciples,decisionImpact,kind(single|multiple|text),options(at least 2 for choice questions),recommendedOptionId,recommendationReason,reversibility(easy|moderate|hard),required. Each option needs id,label,benefits,costs,risks. Compare the options; explain the recommendation and what evidence would change it. If evidence is insufficient, set recommendedOptionId to null and explain why in recommendationReason. Never invent a recommendation. Allow custom answers in the UI. Only skip questions that do not affect the core outcome.\nIf the goal and answers already fully determine the implementation, return JSON {kind:"proposal",restatement,spec,assumptions}. The spec needs at least one acceptance criterion. Do not implement anything.`;
}

export function buildUnderstandingPrompt(goal: GoalRecord, questionnaire: ClarificationQuestionnaire): string {
  return `Use the original goal and this complete questionnaire response to produce the final goal understanding in one response.\nGoal: ${goal.rawInput}\nQuestionnaire: ${JSON.stringify(questionnaire)}\nAnswers: ${JSON.stringify(goal.questionnaireAnswers)}\nRead AGENTS.md, LESSONS.md and docs/code-standards.md. Return only JSON {kind:"proposal",restatement,spec,assumptions}. Restate the desired outcome, scope and observable result in the user's language. The spec must capture acceptanceCriteria,nonGoals,constraints,allowedPaths,forbiddenPaths,requiredEvidence,manualApprovalTriggers. Include every unresolved assumption explicitly; never invent user decisions. Do not ask more questions and do not implement anything.`;
}

function parseJson(text: string): unknown {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(stripped); } catch { throw new DomainError("INVALID_SPEC", "Expected a structured JSON response"); }
}

export function parseClarificationResponse(text: string): ClarificationResponse {
  const value = parseJson(text) as Record<string, unknown>;
  if (value.kind === "questionnaire") {
    const parsed = ClarificationQuestionnaireSchema.safeParse(value.questionnaire);
    if (!parsed.success) throw new DomainError("INVALID_QUESTIONNAIRE", `Invalid questionnaire: ${parsed.error.message}`);
    const ids = new Set<string>();
    for (const question of parsed.data.questions) {
      if (ids.has(question.id)) throw new DomainError("INVALID_QUESTIONNAIRE", "Question IDs must be unique");
      ids.add(question.id);
      const optionIds = new Set(question.options.map((option) => option.id));
      if (optionIds.size !== question.options.length) throw new DomainError("INVALID_QUESTIONNAIRE", `Duplicate option IDs in question ${question.id}`);
      if (question.kind === "text" && question.options.length !== 2) throw new DomainError("INVALID_QUESTIONNAIRE", `Text question ${question.id} still needs two illustrative options`);
      if (question.kind !== "text" && question.options.length < 2) throw new DomainError("INVALID_QUESTIONNAIRE", `Choice question ${question.id} needs at least two options`);
    }
    return { kind: "questionnaire", questionnaire: parsed.data };
  }
  if (value.kind === "questions") {
    const questions = (value as { questions: unknown[] }).questions;
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > 5 || questions.some((q) => typeof q !== "string" || !q.trim())) throw new DomainError("INVALID_SPEC", "Questions must contain 1–5 non-empty strings");
    return { kind: "questions", questions: questions as string[] };
  }
  if (value.kind !== "proposal") throw new DomainError("INVALID_SPEC", "Unknown structured response kind");
  const parsed = GoalSpecSchema.safeParse(value.spec);
  if (!parsed.success || parsed.data.acceptanceCriteria.length === 0) throw new DomainError("INVALID_SPEC", "Proposal spec has invalid or empty acceptance criteria");
  if (typeof value.restatement !== "string" || !Array.isArray(value.assumptions) || value.assumptions.some((a) => typeof a !== "string")) throw new DomainError("INVALID_SPEC", "Proposal needs restatement and assumptions");
  return { kind: "proposal", restatement: value.restatement, spec: parsed.data, assumptions: value.assumptions as string[] };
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
  return `Plan the smallest independently verifiable vertical slices for ${goal.id}. Read project rules. Return JSON {steps:[{id,title,outcome,dependsOn,acceptanceIds,stopCondition}]}. Use existing dependencies and acceptance IDs. Spec: ${JSON.stringify(goal.spec)}`;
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
