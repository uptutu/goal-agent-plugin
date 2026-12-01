import { describe, expect, it, vi } from "vitest";
import { GoalSpecSchema, type GoalSpec } from "../../shared/model";
import { buildClarificationPrompt, parseClarificationResponse, parsePlanningResponse } from "./clarification";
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
  it("reads issues through an injected gh command", async () => {
    const gh = vi.fn().mockResolvedValue(JSON.stringify({ title: "Bug", body: "Steps", url: "https://example.test/1" }));
    await expect(readSource({ kind: "issue", url: "https://github.com/o/r/issues/1" }, gh)).resolves.toMatchObject({ title: "Bug" });
    expect(gh).toHaveBeenCalledWith(["issue", "view", "1", "--repo", "o/r", "--json", "title,body,url"]);
  });
});
