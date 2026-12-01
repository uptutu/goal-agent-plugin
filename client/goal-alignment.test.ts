import { describe, expect, it } from "vitest";
import { canSubmitQuestionnaire, initialAnswers } from "./goal-alignment";

describe("goal alignment helpers", () => {
  const questions = [
    { id: "q1", kind: "single", required: true, recommendedOptionId: "a" },
    { id: "q2", kind: "text", required: true, recommendedOptionId: null },
    { id: "q3", kind: "multiple", required: false, recommendedOptionId: null },
  ];
  it("prefills recommendations but requires explicit text answers", () => {
    const answers = initialAnswers(questions, []);
    expect(answers[0].selectedOptionIds).toEqual(["a"]);
    expect(canSubmitQuestionnaire(questions, answers)).toBe(false);
    answers[1].customResponse = "My answer";
    answers[2].skipped = true;
    expect(canSubmitQuestionnaire(questions, answers)).toBe(true);
  });
  it("restores saved custom answers instead of recommendations", () => {
    expect(initialAnswers(questions, [{ questionId: "q1", selectedOptionIds: ["b"], customResponse: "Other", skipped: false }])[0]).toMatchObject({ selectedOptionIds: ["b"], customResponse: "Other" });
  });
  it("allows optional questions to be skipped but not required questions", () => {
    const answers = initialAnswers(questions, []);
    answers[1].customResponse = "Done";
    answers[0].skipped = true;
    expect(canSubmitQuestionnaire(questions, answers)).toBe(false);
    answers[0].skipped = false;
    answers[2].skipped = true;
    expect(canSubmitQuestionnaire(questions, answers)).toBe(true);
  });
});
