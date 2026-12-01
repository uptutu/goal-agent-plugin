import type { ClarificationAnswer, GoalSpec } from "../shared/model";

export function initialAnswers(questions: Array<{ id: string; recommendedOptionId: string | null }>, saved: ClarificationAnswer[]): ClarificationAnswer[] {
  return questions.map((question) => saved.find((answer) => answer.questionId === question.id) ?? {
    questionId: question.id,
    selectedOptionIds: question.recommendedOptionId ? [question.recommendedOptionId] : [],
    customResponse: "", skipped: false,
  });
}

export function canSubmitQuestionnaire(questions: Array<{ id: string; kind: string; required: boolean }>, answers: ClarificationAnswer[]): boolean {
  return questions.every((question) => {
    const answer = answers.find((item) => item.questionId === question.id);
    if (!answer) return !question.required;
    if (answer.skipped) return !question.required;
    if (question.kind === "text") return Boolean(answer.customResponse.trim());
    return Boolean(answer.selectedOptionIds.length || answer.customResponse.trim());
  });
}

export function editableSpec(spec: GoalSpec): GoalSpec {
  return structuredClone(spec);
}

export function lines(value: string): string[] {
  return value.split("\n").map((item) => item.trim()).filter(Boolean);
}
