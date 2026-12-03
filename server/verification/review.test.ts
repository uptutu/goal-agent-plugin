import { describe, expect, it } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema, type AcceptanceCriterion, type GoalRecord } from "../../shared/model";
import { buildIndependentReviewPrompt, enforceReviewOutput, evaluateReview, parseReviewOutput, reviewCriteria } from "./review";
import { workflowBootstrapSpec } from "../projects/workflow";

const NOW = "2026-12-02T00:00:00.000Z";
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

function criterion(overrides: Partial<AcceptanceCriterion> = {}): AcceptanceCriterion {
  return { id: "ac1", description: "The change keeps the tests green", kind: "objective_gate", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true, ...overrides };
}

function goal(overrides: Partial<GoalRecord> = {}): GoalRecord {
  return GoalRecordSchema.parse({
    schemaVersion: 2, id: "goal_1", workspaceId: "project:v1:paseo_a", kind: "product", status: "approved",
    rawInput: "make it work", specRevision: 1, createdAt: NOW, confirmedAt: NOW,
    spec: {
      title: "Ship the reviewer contract", problem: "Reviews were unstructured", desiredOutcome: "Every review states a verdict and per-criterion evidence",
      nonGoals: ["no new runtime"], users: ["reviewer"], constraints: ["read only"], acceptanceCriteria: [criterion()],
      allowedPaths: ["server/"], forbiddenPaths: ["client/"], requiredEvidence: [], manualApprovalTriggers: [],
    },
    acceptance: [criterion()],
    ...overrides,
  }) as GoalRecord;
}

function run(overrides: Record<string, unknown> = {}) {
  return WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "verifying", baseSha: BASE_SHA, headSha: HEAD_SHA, agentIds: [], plan: [], startedAt: NOW, currentStep: "verify", ...overrides });
}

describe("parseReviewOutput", () => {
  it("reads the verdict and the per-criterion report", () => {
    const parsed = parseReviewOutput('PASS\n{"criteria":[{"id":"ac1","status":"passed","evidence":"tests pass"}]}');
    expect(parsed).toEqual({ ok: true, output: { verdict: "PASS", criteria: [{ id: "ac1", status: "passed", evidence: "tests pass" }] } });
  });

  it("rejects output whose first line is not a verdict", () => {
    const parsed = parseReviewOutput('looks fine\n{"criteria":[]}');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(/PASS, FAIL or BLOCKED/i);
  });

  it("rejects a negated verdict", () => {
    expect(parseReviewOutput("This is not PASS").ok).toBe(false);
  });
  it.each(['PASS but the change failed\n{"criteria":[]}', 'PASS\n{"criteria":[]}\nFinal verdict FAIL'])("rejects contradictory text around the report", (text) => {
    expect(parseReviewOutput(text).ok).toBe(false);
  });

  it("rejects output without the JSON report", () => {
    const parsed = parseReviewOutput("PASS");
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(/JSON/i);
  });

  it("rejects an invalid criterion status", () => {
    const parsed = parseReviewOutput('PASS\n{"criteria":[{"id":"ac1","status":"green","evidence":"x"}]}');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(/invalid status/i);
  });

  it("rejects a criterion without evidence", () => {
    const parsed = parseReviewOutput('PASS\n{"criteria":[{"id":"ac1","status":"passed","evidence":"  "}]}');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(/evidence/i);
  });

  it("rejects a duplicated criterion id", () => {
    const parsed = parseReviewOutput('PASS\n{"criteria":[{"id":"ac1","status":"passed","evidence":"x"},{"id":"ac1","status":"failed","evidence":"y"}]}');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(/twice/i);
  });
});

describe("evaluateReview", () => {
  const reviewCriterion = criterion({ id: "ac1", kind: "independent_review" });

  it("maps reported results onto the criteria of this goal", () => {
    const evaluation = evaluateReview('PASS\n{"criteria":[{"id":"ac1","status":"passed","evidence":"diff matches the spec"}]}', [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "passed", evidence: "diff matches the spec" });
  });

  it("blocks a criterion the reviewer did not report", () => {
    const evaluation = evaluateReview('PASS\n{"criteria":[]}', [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "blocked" });
  });

  it("fails the review when it reports criteria of another goal", () => {
    const evaluation = evaluateReview('PASS\n{"criteria":[{"id":"other_goal_ac","status":"passed","evidence":"x"}]}', [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "failed" });
    expect(evaluation.reason).toMatch(/do not belong to this goal/i);
  });

  it("lets a FAIL verdict tighten a passed criterion", () => {
    const evaluation = evaluateReview('FAIL\n{"criteria":[{"id":"ac1","status":"passed","evidence":"x"}]}', [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "failed" });
  });

  it("lets a BLOCKED verdict tighten a passed criterion", () => {
    const evaluation = evaluateReview('BLOCKED\n{"criteria":[{"id":"ac1","status":"passed","evidence":"x"}]}', [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "blocked" });
  });

  it("keeps a failed criterion failed under any verdict", () => {
    const evaluation = evaluateReview('BLOCKED\n{"criteria":[{"id":"ac1","status":"failed","evidence":"x"}]}', [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "failed" });
  });

  it("fails every criterion when the output is malformed", () => {
    const evaluation = evaluateReview("looks fine", [reviewCriterion]);
    expect(evaluation.results.get("ac1")).toMatchObject({ status: "failed" });
    expect(evaluation.reason).toBeTruthy();
  });
});

describe("buildIndependentReviewPrompt", () => {
  it("reviews branch initialization only within the newly confirmed specification", () => {
    const current = buildIndependentReviewPrompt({ goal: goal({ workflowBootstrap: true, spec: workflowBootstrapSpec() }), run: run() });
    expect(current).toContain("Verify local main (stable) and dev (development) exist");
    expect(current).toContain("existing Goal/execution baselines were not rebound");
    const legacy = buildIndependentReviewPrompt({ goal: goal({ workflowBootstrap: true, spec: workflowBootstrapSpec(1) }), run: run() });
    expect(legacy).toContain("This is a legacy file-only initialization Goal");
    expect(legacy).not.toContain("Verify local main (stable) and dev (development) exist");
  });

  it("applies the shared workflow contract and bootstrap preservation checks", () => {
    const prompt = buildIndependentReviewPrompt({ goal: { ...goal(), workflowBootstrap: true }, run: run(), cwd: "/tmp/worktree" });
    expect(prompt).toContain("Project workflow contract");
    expect(prompt).toContain("existing content was preserved");
    expect(prompt).toContain("no product files changed");
  });
  it("carries the confirmed spec, acceptance ids and both SHAs", () => {
    const prompt = buildIndependentReviewPrompt({ goal: goal(), run: run(), cwd: "/tmp/worktree" });
    expect(prompt).toContain("Ship the reviewer contract");
    expect(prompt).toContain("Reviews were unstructured");
    expect(prompt).toContain("Every review states a verdict and per-criterion evidence");
    expect(prompt).toContain("ac1");
    expect(prompt).toContain(BASE_SHA);
    expect(prompt).toContain(HEAD_SHA);
    expect(prompt).toContain("/tmp/worktree");
  });

  it("asks for the first-line verdict and the criteria report", () => {
    const prompt = buildIndependentReviewPrompt({ goal: goal(), run: run() });
    expect(prompt).toMatch(/PASS, FAIL or BLOCKED/);
    expect(prompt).toContain('{"criteria":[{"id":"<criterion id>","status":"passed|failed|blocked"');
  });

  it("lists the independent-review criteria that must be reported individually", () => {
    const target = goal({ acceptance: [criterion({ id: "ac_gate", kind: "objective_gate" }), criterion({ id: "ac_review", kind: "independent_review" })] });
    const prompt = buildIndependentReviewPrompt({ goal: target, run: run() });
    expect(prompt).toContain("Report these criterion ids individually: ac_review");
  });

  it("blocks when the goal has no confirmed spec", () => {
    const target = goal();
    delete target.spec;
    const prompt = buildIndependentReviewPrompt({ goal: target, run: run() });
    expect(prompt).toContain("No confirmed specification is recorded");
    expect(prompt).toContain("BLOCKED");
  });

  it("falls back to the spec criteria when the goal has no acceptance list", () => {
    const target = goal();
    target.acceptance = [];
    expect(reviewCriteria(target).map((item) => item.id)).toEqual(["ac1"]);
  });
});

describe("enforceReviewOutput", () => {
  const reviewCriterion = criterion({ id: "ac_review", kind: "independent_review" });
  const passed = 'PASS\n{"criteria":[{"id":"ac_review","status":"passed","evidence":"the diff matches the spec"}]}';

  it("keeps PASS when every criterion of the goal was answered as passed", () => {
    const output = enforceReviewOutput(passed, [reviewCriterion]);
    expect(output.split("\n")[0]).toBe("PASS");
    expect(output).toContain("ac_review");
  });

  it("never reports PASS when a criterion was not answered", () => {
    const output = enforceReviewOutput('PASS\n{"criteria":[]}', [reviewCriterion]);
    expect(output.split("\n")[0]).toBe("BLOCKED");
    expect(output).toContain("did not report");
  });

  it("never reports PASS for a malformed review", () => {
    const output = enforceReviewOutput("looks fine", [reviewCriterion]);
    expect(output.split("\n")[0]).toBe("FAIL");
    expect(output).toContain("PASS, FAIL or BLOCKED");
  });

  it("never reports PASS for a review that answers another goal", () => {
    const output = enforceReviewOutput('PASS\n{"criteria":[{"id":"ac_elsewhere","status":"passed","evidence":"x"}]}', [reviewCriterion]);
    expect(output.split("\n")[0]).toBe("FAIL");
  });

  it("keeps a reported FAIL verdict", () => {
    const output = enforceReviewOutput('FAIL\n{"criteria":[{"id":"ac_review","status":"passed","evidence":"x"}]}', [reviewCriterion]);
    expect(output.split("\n")[0]).toBe("FAIL");
  });

  it("is stable when the normalised output is normalised again", () => {
    const once = enforceReviewOutput(passed, [reviewCriterion]);
    expect(enforceReviewOutput(once, [reviewCriterion])).toBe(once);
    const blocked = enforceReviewOutput('PASS\n{"criteria":[]}', [reviewCriterion]);
    expect(enforceReviewOutput(blocked, [reviewCriterion])).toBe(blocked);
  });
});
