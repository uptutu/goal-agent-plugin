import { describe, expect, it } from "vitest";
import { canOrganizeGoal, goalBucket } from "./goal-organization";

describe("goal organization", () => {
  it("groups terminal statuses into history while failed stays current", () => {
    expect(goalBucket({ status: "merged" })).toBe("history");
    expect(goalBucket({ status: "rejected" })).toBe("history");
    expect(goalBucket({ status: "canceled" })).toBe("history");
    expect(goalBucket({ status: "failed" })).toBe("current");
  });

  it("gives trash precedence over archive and archive precedence over status", () => {
    expect(goalBucket({ status: "merged", archivedAt: "2026-12-03T00:00:00.000Z" })).toBe("history");
    expect(goalBucket({ status: "failed", deletedAt: "2026-12-03T00:00:00.000Z" })).toBe("trash");
  });

  it("only permits organization while stopped and restore while hidden", () => {
    expect(canOrganizeGoal({ status: "running" }, "trash")).toBe(false);
    expect(canOrganizeGoal({ status: "canceled" }, "archive")).toBe(true);
    expect(canOrganizeGoal({ status: "failed" }, "trash")).toBe(true);
    expect(canOrganizeGoal({ status: "approved", archivedAt: "2026-12-03T00:00:00.000Z" }, "restore")).toBe(true);
    expect(canOrganizeGoal({ status: "approved" }, "restore")).toBe(false);
  });
});
