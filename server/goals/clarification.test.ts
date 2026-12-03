import { describe, expect, it, vi } from "vitest";
import { ClarificationOptionSchema, GoalSpecSchema, type GoalSpec } from "../../shared/model";
import { buildClarificationPrompt, buildPlanningPrompt, buildUnderstandingPrompt, parseClarificationResponse, parsePlanningResponse, validateQuestionnaireAnswers } from "./clarification";
import { readSource } from "../intake/source";
import { workflowBootstrapSpec } from "../projects/workflow";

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
  it("shares the workflow contract across clarification, understanding and planning", () => {
    const questionnaire = { schemaVersion: 1, questions: [] } as never;
    for (const prompt of [buildClarificationPrompt(goal, "context"), buildUnderstandingPrompt(goal, questionnaire), buildPlanningPrompt(goal)]) {
      expect(prompt).toContain("Project workflow contract");
      expect(prompt).toContain("independent review by a separate session");
      expect(prompt).toContain("remain Not run");
    }
  });
  it("parses and bounds the canonical workflow bootstrap proposal", () => {
    const proposal = {
      kind: "proposal", workflowBootstrap: true, restatement: "Initialize missing workflow files", assumptions: [],
      spec: workflowBootstrapSpec(),
    };
    expect(parseClarificationResponse(JSON.stringify(proposal))).toMatchObject({ kind: "proposal", spec: proposal.spec });
    expect(() => parseClarificationResponse(JSON.stringify({ ...proposal, spec: { ...proposal.spec, allowedPaths: ["src/"] } }))).toThrow(/canonical scope/);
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
  it("parses a proposal summary and caps it at the display budget", () => {
    const response = parseClarificationResponse(JSON.stringify({ kind: "proposal", summary: "导".repeat(60), restatement: "CSV export", spec, assumptions: [] }));
    expect(response.kind).toBe("proposal");
    if (response.kind !== "proposal") throw new Error("A proposal was expected");
    expect([...(response.summary ?? "")]).toHaveLength(35);
    expect(response.summary?.endsWith("…")).toBe(true);
  });
  it("accepts a proposal from an agent that predates the summary", () => {
    const response = parseClarificationResponse(JSON.stringify({ kind: "proposal", restatement: "CSV export", spec, assumptions: [] }));
    expect(response).toMatchObject({ kind: "proposal", summary: undefined });
  });
  it("asks the agent for a semantic summary in the user's language", () => {
    expect(buildClarificationPrompt(goal, "context")).toContain("summary");
    expect(buildUnderstandingPrompt(goal, { schemaVersion: 1, questions: [] } as never)).toContain("35 Unicode characters");
  });
  it("states the proposal contract on both clarification paths", () => {
    const prompts = [
      buildClarificationPrompt(goal, "context"),
      buildUnderstandingPrompt(goal, { schemaVersion: 1, questions: [] } as never),
    ];
    for (const prompt of prompts) {
      // Every field the specification schema requires, by name.
      for (const field of ["title", "problem", "desiredOutcome", "nonGoals", "users", "constraints",
        "acceptanceCriteria", "allowedPaths", "forbiddenPaths", "requiredEvidence", "manualApprovalTriggers"]) {
        expect(prompt).toContain(`spec.${field}`);
      }
      // The acceptance criterion is an object with its own fields and its own enumeration.
      expect(prompt).toContain("objective_gate|red|break|independent_review|real_use");
      for (const field of ["id", "description", "kind", "command", "expectedExitCode", "requiredArtifacts", "appliesToPaths", "required"]) {
        expect(prompt).toContain(field);
      }
      expect(prompt).toContain("at least one criterion");
    }
  });
  it("ships an example proposal that the parser accepts", () => {
    for (const prompt of [buildClarificationPrompt(goal, "context"), buildUnderstandingPrompt(goal, { schemaVersion: 1, questions: [] } as never)]) {
      const example = /Example proposal: (\{.*\})/.exec(prompt)?.[1];
      expect(example).toBeTruthy();
      const parsed = parseClarificationResponse(example!);
      expect(parsed.kind).toBe("proposal");
      if (parsed.kind !== "proposal") throw new Error("The documented example must be a proposal");
      expect(parsed.summary).toBe("导出月度账本 CSV");
      expect(parsed.spec.acceptanceCriteria[0]?.kind).toBe("objective_gate");
      expect(parsed.spec.title).toBe("Export the ledger as CSV");
    }
  });
  it("states the questionnaire option contract", () => {
    const prompt = buildClarificationPrompt(goal, "context");
    expect(prompt).toContain("exactly two illustrative options");
    expect(prompt).toContain("never an array");
    const example = /Example option: (\{.*\})/.exec(prompt)?.[1];
    expect(example).toBeTruthy();
    expect(ClarificationOptionSchema.safeParse(JSON.parse(example!)).success).toBe(true);
  });
  it("accepts exactly two text-question examples and rejects three", () => {
    const question = {
      id: "q1", title: "What should be counted?", firstPrinciples: "The count defines the result.",
      decisionImpact: "It changes the acceptance result.", kind: "text",
      options: [
        { id: "one", label: "One heading level", benefits: "Narrow count", costs: "Less complete", risks: "Misses nested headings" },
        { id: "all", label: "All heading levels", benefits: "Full outline", costs: "More output", risks: "Can be noisy" },
      ],
      recommendedOptionId: null, recommendationReason: "Need the user's choice.", reversibility: "easy", required: true,
    };
    const valid = { kind: "questionnaire", questionnaire: { schemaVersion: 1, questions: [question] } };
    expect(parseClarificationResponse(JSON.stringify(valid))).toMatchObject({ kind: "questionnaire" });
    expect(() => parseClarificationResponse(JSON.stringify({
      ...valid,
      questionnaire: { schemaVersion: 1, questions: [{ ...question, options: [...question.options, { ...question.options[0], id: "more" }] }] },
    }))).toThrow(/exactly two illustrative options/i);
    expect(() => parseClarificationResponse(JSON.stringify({
      ...valid,
      questionnaire: { schemaVersion: 1, questions: [{ ...question, options: [{ ...question.options[0], benefits: ["fast"] }, question.options[1]] }] },
    }))).toThrow(/benefits/i);
  });
  it("reports questionnaire paths by index without echoing question IDs", () => {
    const secretQuestionId = "private-question-id";
    const response = {
      kind: "questionnaire",
      questionnaire: {
        schemaVersion: 1,
        questions: [{
          id: secretQuestionId, firstPrinciples: "A choice matters", decisionImpact: "Changes the result",
          kind: "single", options: [], recommendedOptionId: null, recommendationReason: "No recommendation",
          reversibility: "easy", required: true,
        }],
      },
    };
    let message = "";
    try {
      parseClarificationResponse(JSON.stringify(response));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("questionnaire.questions[0].title");
    expect(message).not.toContain(secretQuestionId);
  });
  it("keeps semantic questionnaire errors on indexed paths", () => {
    const secretQuestionId = "private-semantic-question-id";
    const question = {
      id: secretQuestionId, title: "Choose", firstPrinciples: "It matters", decisionImpact: "Changes scope",
      kind: "single", options: [
        { id: "duplicate", label: "One", benefits: "Fast", costs: "Narrow", risks: "Misses cases" },
        { id: "duplicate", label: "Two", benefits: "Broad", costs: "Slow", risks: "More work" },
      ],
      recommendedOptionId: null, recommendationReason: "No preference", reversibility: "easy", required: true,
    };
    expect(() => parseClarificationResponse(JSON.stringify({
      kind: "questionnaire", questionnaire: { schemaVersion: 1, questions: [question] },
    }))).toThrow(/questionnaire\.questions\[0\]\.options: duplicate id/);
    try {
      parseClarificationResponse(JSON.stringify({
        kind: "questionnaire", questionnaire: { schemaVersion: 1, questions: [question] },
      }));
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).not.toContain(secretQuestionId);
    }
  });
  it("rejects duplicate acceptance IDs and reports invalid restatement or assumptions precisely", () => {
    const duplicateSpec = { ...spec, acceptanceCriteria: [spec.acceptanceCriteria[0]!, spec.acceptanceCriteria[0]!] };
    expect(() => parseClarificationResponse(JSON.stringify({
      kind: "proposal", restatement: "CSV export", spec: duplicateSpec, assumptions: [],
    }))).toThrow(/spec\.acceptanceCriteria\[1\]\.id: duplicate value/);
    expect(() => parseClarificationResponse(JSON.stringify({
      kind: "proposal", restatement: " ", spec, assumptions: ["   "],
    }))).toThrow(/proposal\.restatement: missing or empty value; proposal\.assumptions\[0\]: missing or empty value/);
  });
  it("reads issues through an injected gh command", async () => {
    const gh = vi.fn().mockResolvedValue(JSON.stringify({ title: "Bug", body: "Steps", url: "https://example.test/1" }));
    await expect(readSource({ kind: "issue", url: "https://github.com/o/r/issues/1" }, gh)).resolves.toMatchObject({ title: "Bug" });
    expect(gh).toHaveBeenCalledWith(["issue", "view", "1", "--repo", "o/r", "--json", "title,body,url"]);
  });
});
