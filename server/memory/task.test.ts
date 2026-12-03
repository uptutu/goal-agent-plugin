import { describe, expect, it } from "vitest";
import { GoalRecordSchema } from "../../shared/model";
import { memoryTaskSignals } from "./task";

describe("memory task signals", () => {
  it("uses confirmed goal text and paths with bounded, distinct terms", () => {
    const goal = GoalRecordSchema.parse({
      schemaVersion: 2, id: "g1", workspaceId: "project:v1:alpha",
      status: "approved", kind: "maintenance", rawInput: "Fix timeout Timeout 澄清超时",
      createdAt: "2026-12-03T00:00:00.000Z",
      boundaries: { allowPaths: ["server/goals", "server/goals", ""], forbidPaths: [] },
    });
    expect(memoryTaskSignals(goal)).toEqual({
      taskType: "maintenance", paths: ["server/goals"],
      keywords: ["fix", "timeout", "澄清超时"],
    });
    goal.rawInput = Array.from({ length: 100 }, (_, index) => `token${index}`).join(" ");
    expect(memoryTaskSignals(goal).keywords).toHaveLength(64);
  });
});
