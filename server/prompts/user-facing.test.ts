import { describe, expect, it } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema } from "../../shared/model";
import { buildClarificationCorrectionPrompt, buildClarificationPrompt, buildPlanningPrompt, buildUnderstandingPrompt } from "../goals/clarification";
import { DomainError } from "../errors";
import { buildIndependentReviewPrompt } from "../verification/review";

const goal = GoalRecordSchema.parse({
  schemaVersion: 2, id: "goal_export", workspaceId: "project:v1:export", kind: "product", status: "approved",
  rawInput: "第一条是收尾 M3，跑通 verify-m3", specRevision: 1, createdAt: "2026-12-03T00:00:00.000Z",
  spec: {
    title: "Export monthly ledger", problem: "The ledger cannot be downloaded", desiredOutcome: "Download the selected month's entries",
    nonGoals: [], users: [], constraints: [], allowedPaths: [], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
    acceptanceCriteria: [{ id: "verify-m3", description: "The CSV contains the selected month's entries", kind: "independent_review", command: ["npm", "run", "verify-m3"] }],
  },
});
const questionnaire = { schemaVersion: 1 as const, questions: [] };
const run = WorkflowRunSchema.parse({
  schemaVersion: 1, id: "run_export", goalId: goal.id, attempt: 1, status: "verifying", startedAt: "2026-12-03T00:00:00.000Z",
});
const clarification = buildClarificationPrompt(goal, "M3 implements monthly ledger export");

describe("user-facing prompt language", () => {
  it.each([
    ["clarification", clarification],
    ["understanding", buildUnderstandingPrompt(goal, questionnaire)],
    ["planning", buildPlanningPrompt(goal)],
    ["review", buildIndependentReviewPrompt({ goal, run })],
    ["schema correction", buildClarificationCorrectionPrompt(clarification, new DomainError("INVALID_SPEC", "Proposal spec has no acceptance criteria"))!],
  ])("requires concrete explanations in %s", (_stage, prompt) => {
    expect(prompt).toContain("one concise, self-contained sentence");
    expect(prompt).toContain("concrete action, affected behavior and observable result");
    expect(prompt).toContain("questionnaire titles, option labels");
    expect(prompt).toContain("acceptance descriptions, approval triggers");
    expect(prompt).toContain("plan titles/outcomes/stop conditions, opportunity proposals and review explanations");
    expect(prompt).toContain("Read relevant code and documentation");
    expect(prompt).toContain("never guess a milestone's scope or a command's behavior");
    expect(prompt).toContain("Keep machine-readable IDs");
    expect(prompt).toContain("command argv, paths, hashes and evidence references exact");
  });

  it("preserves project identifiers and executable checks in structured specifications", () => {
    expect(buildPlanningPrompt(goal)).toContain('"command":["npm","run","verify-m3"]');
    expect(buildIndependentReviewPrompt({ goal, run })).toContain("Command: npm run verify-m3");
  });
});
