import { describe, expect, it } from "vitest";
import { GOAL_TITLE_MAX_LENGTH, goalDisplayTitle, shortGoalId, truncateGoalTitle } from "./goal-title";

describe("goal display title", () => {
  it("prefers the semantic summary of a clarified goal", () => {
    expect(goalDisplayTitle({ id: "goal_1", summary: "让标题显示语义摘要", rawInput: "把澄清后的标题换成语义摘要" }))
      .toBe("让标题显示语义摘要");
  });

  it("caps a long title at the display budget", () => {
    const title = truncateGoalTitle("标".repeat(60));
    expect([...title]).toHaveLength(GOAL_TITLE_MAX_LENGTH);
    expect(title.endsWith("…")).toBe(true);
  });

  it("counts mixed Chinese and English as characters", () => {
    const title = truncateGoalTitle("导出".repeat(10) + " CSV export");
    expect([...title].length).toBeLessThanOrEqual(GOAL_TITLE_MAX_LENGTH);
    expect(title.startsWith("导出导出")).toBe(true);
  });

  it("never splits an emoji sequence", () => {
    const title = truncateGoalTitle(`${"👍".repeat(40)}`);
    expect(title).not.toContain("�");
    expect([...title].length).toBeLessThanOrEqual(GOAL_TITLE_MAX_LENGTH);
    // The exact cut: 34 whole family sequences and the ellipsis. A split sequence would show up
    // as a stray ZWJ or a replacement character.
    const family = truncateGoalTitle(`${"👨‍👩‍👧".repeat(40)}`);
    expect(family).toBe(`${"👨‍👩‍👧".repeat(34)}…`);
    expect(family).not.toContain("�");
  });

  it("compresses whitespace", () => {
    expect(truncateGoalTitle("  export \n\n the   csv  ")).toBe("export the csv");
  });

  it("falls back to the pending spec before the raw input", () => {
    expect(goalDisplayTitle({
      id: "goal_2",
      pendingSpec: { title: "Pending spec title" },
      restatement: "Restated goal",
      rawInput: "The original long description of the goal",
    })).toBe("Pending spec title");
  });

  it("falls back to the restatement and then to the raw input", () => {
    expect(goalDisplayTitle({ id: "goal_3", restatement: "Restated goal", rawInput: "Original text" })).toBe("Restated goal");
    expect(goalDisplayTitle({ id: "goal_3", rawInput: "Original text" })).toBe("Original text");
  });

  it("falls back to a short id when a record carries no text", () => {
    const title = goalDisplayTitle({ id: "goal_0b1f058d-949d-42e6-8672-6aa4c260f2d2" });
    expect(title).toBe("0b1f058d");
    expect(title.length).toBeLessThanOrEqual(GOAL_TITLE_MAX_LENGTH);
  });

  it("shortens a long uuid id but keeps a short id readable", () => {
    expect(shortGoalId("goal_0b1f058d-949d-42e6-8672-6aa4c260f2d2")).toBe("0b1f058d");
    expect(shortGoalId("goal_answer")).toBe("goal_answer");
  });
});
