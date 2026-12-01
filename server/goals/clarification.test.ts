import { describe, expect, it, vi } from "vitest";
import { GoalSpecSchema, type GoalSpec } from "../../shared/model";
import { buildClarificationPrompt, buildUnderstandingPrompt, parseClarificationResponse, parsePlanningResponse, validateQuestionnaireAnswers } from "./clarification";
import { readSource } from "../intake/source";

const spec: GoalSpec = {
  title: "Export", problem: "No export", desiredOutcome: "CSV", nonGoals: [], users: [], constraints: [],
  acceptanceCriteria: [{ id: "ac1", description: "tests", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
  allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
};
const goal = { id: "g1", rawInput: "Add export", spec: undefined, clarificationAnswers: [] } as never;

describe("clarification", () => {
  it("parses a structured proposal", () => {
    expect(parseClarificationResponse(JSON.stringify({ kind: "proposal", restatement: "CSV export", spec, assumptions: [] })).kind).toBe("proposal");
  });
  it("rejects prose and missing acceptance", () => {
    expect(() => parseClarificationResponse("Yes, I understand.")).toThrow(/structured/i);
    expect(() => parseClarificationResponse(JSON.stringify({ kind: "proposal", restatement: "x", spec: { ...spec, acceptanceCriteria: [] }, assumptions: [] }))).toThrow(/acceptance/i);
  });
  it("rejects cyclic and missing workflow dependencies", () => {
    const step = { id: "s1", title: "Build", outcome: "Works", dependsOn: [], acceptanceIds: ["ac1"], stopCondition: "fail" };
    expect(() => parsePlanningResponse(JSON.stringify({ steps: [{ ...step, dependsOn: ["missing"] }] }))).toThrow(/dependency/i);
    expect(() => parsePlanningResponse(JSON.stringify({ steps: [{ ...step, dependsOn: ["s2"] }, { ...step, id: "s2", dependsOn: ["s1"] }] }))).toThrow(/cycle/i);
    expect(parsePlanningResponse(JSON.stringify({ steps: [step] })).steps).toHaveLength(1);
  });
  it("asks the agent to read project rules", () => {
    expect(buildClarificationPrompt(goal, "context")).toContain("AGENTS.md");
  });
  it("requires a complete first-principles questionnaire with option comparisons", () => {
    const question = {
      id: "q1", title: "How should the first release be validated?", firstPrinciples: "The constraint is fast feedback.",
      decisionImpact: "Local validation cannot prove multi-user access.", kind: "single",
      options: [
        { id: "local", label: "Local", benefits: "Fast", costs: "No remote access", risks: "Limited evidence" },
        { id: "hosted", label: "Hosted", benefits: "Remote access", costs: "Setup and cost", risks: "Provider dependency" },
      ],
      recommendedOptionId: "local", recommendationReason: "Fast feedback is the primary constraint.", reversibility: "easy", required: true,
    };
    const questionnaire = { schemaVersion: 1, questions: [question] };
    expect(parseClarificationResponse(JSON.stringify({ kind: "questionnaire", questionnaire }))).toMatchObject({ kind: "questionnaire", questionnaire });
    expect(buildClarificationPrompt(goal, "context")).toContain("first principles");
    expect(() => parseClarificationResponse(JSON.stringify({ kind: "questionnaire", questionnaire: { schemaVersion: 1, questions: [{ ...question, options: [{ ...question.options[0], benefits: "" }, question.options[1]] }] } }))).toThrow(/benefits/i);
    expect(() => validateQuestionnaireAnswers(questionnaire as never, [{ questionId: "q1", selectedOptionIds: ["missing"], customResponse: "", skipped: false }])).toThrow(/unknown option/i);
    expect(() => validateQuestionnaireAnswers(questionnaire as never, [{ questionId: "q1", selectedOptionIds: [], customResponse: "", skipped: true }])).toThrow(/required/i);
    expect(() => validateQuestionnaireAnswers(questionnaire as never, [{ questionId: "q1", selectedOptionIds: ["local"], customResponse: "", skipped: false }])).not.toThrow();
  });
  it("sends all questionnaire answers in a single understanding request", () => {
    const source = { rawInput: "Ship", questionnaireAnswers: [{ questionId: "q1", selectedOptionIds: ["local"], customResponse: "", skipped: false }] };
    const prompt = buildUnderstandingPrompt(source as never, { schemaVersion: 1, questions: [] });
    expect(prompt).toContain("complete questionnaire response");
    expect(prompt).toContain('"questionId":"q1"');
    expect(prompt).toContain("Do not ask more questions");
  });
  it("reads issues through an injected gh command", async () => {
    const gh = vi.fn().mockResolvedValue(JSON.stringify({ title: "Bug", body: "Steps", url: "https://example.test/1" }));
    await expect(readSource({ kind: "issue", url: "https://github.com/o/r/issues/1" }, gh)).resolves.toMatchObject({ title: "Bug" });
    expect(gh).toHaveBeenCalledWith(["issue", "view", "1", "--repo", "o/r", "--json", "title,body,url"]);
  });
});
