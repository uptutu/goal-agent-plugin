import { describe, expect, it } from "vitest";
import type { GoalRow } from "../shared/snapshot";
import { filterGoals, goalsInBucket, visibleGoals } from "./goal-list";

const goal = (id: string, status: string, overrides: Partial<GoalRow> = {}): GoalRow => ({
  id,
  owner: null,
  status,
  title: id,
  source: null,
  workspaceId: "project:v1:project_a",
  acceptance: [],
  allowPaths: [],
  forbidPaths: [],
  mergedSha: null,
  createdAt: "2026-12-03T00:00:00.000Z",
  specHash: null,
  specRevision: 1,
  rawInput: "",
  restatement: null,
  assumptions: [],
  clarificationQuestions: [],
  clarificationAnswers: [],
  clarificationMessages: [],
  questionnaireAnswers: [],
  clarificationPhase: "idle",
  riskLevel: "low",
  kind: "product",
  mergedAt: null,
  resumeStatus: null,
  archivedAt: null,
  deletedAt: null,
  blockedReason: null,
  humanStopped: false,
  ...overrides,
});

describe("goal list helpers", () => {
  const goals = [
    goal("active", "running"),
    goal("done", "merged", { archivedAt: "2026-12-03T00:00:00.000Z" }),
    goal("removed", "canceled", { deletedAt: "2026-12-03T00:00:00.000Z" }),
  ];

  it("defaults to current goals and separates history from trash", () => {
    expect(visibleGoals(goals).map(({ id }) => id)).toEqual(["active"]);
    expect(goalsInBucket(goals, "history").map(({ id }) => id)).toEqual(["done"]);
    expect(goalsInBucket(goals, "trash").map(({ id }) => id)).toEqual(["removed"]);
  });

  it("searches title, id, and original input while filtering by status", () => {
    const searchable = [goal("one", "failed", { rawInput: "Refresh the dashboard" }), goal("two", "running")];
    expect(filterGoals(searchable, "DASHBOARD", "all").map(({ id }) => id)).toEqual(["one"]);
    expect(filterGoals(searchable, "", "running").map(({ id }) => id)).toEqual(["two"]);
  });
});
