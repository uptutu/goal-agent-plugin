import { GoalSpecSchema, type GoalRecord, type GoalSpec } from "../../shared/model";
import { DomainError } from "../errors";

export type ClarificationResponse = { kind: "questions"; questions: string[] } | { kind: "proposal"; restatement: string; spec: GoalSpec; assumptions: string[] };
export type WorkflowPlan = { steps: Array<{ id: string; title: string; outcome: string; dependsOn: string[]; acceptanceIds: string[]; stopCondition: string }> };

export function buildClarificationPrompt(goal: GoalRecord, projectContext: string): string {
  return `Read AGENTS.md, LESSONS.md and docs/code-standards.md before responding.\nGoal: ${goal.rawInput}\nContext: ${projectContext}\nAnswers: ${JSON.stringify(goal.clarificationAnswers ?? [])}\nAsk at most 5 implementation-changing questions, or return JSON {kind:"proposal",restatement,spec,assumptions}. The spec needs at least one acceptance criterion. Do not implement anything.`;
}

function parseJson(text: string): unknown {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(stripped); } catch { throw new DomainError("INVALID_SPEC", "Expected a structured JSON response"); }
}

export function parseClarificationResponse(text: string): ClarificationResponse {
  const value = parseJson(text) as Record<string, unknown>;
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
