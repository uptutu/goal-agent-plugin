import { describe, expect, it } from "vitest";
import { canConfirm, formatEvidenceStatus, getGoalProgress, getGoalStatusMeta, isWaitingForPerson, selectCurrentGoal } from "./goal-view";

describe("goal view helpers", () => {
  it("shows confirmation only while awaiting confirmation", () => {
    expect(canConfirm({ status: "awaiting-confirmation" })).toBe(true);
    expect(canConfirm({ status: "running" })).toBe(false);
  });
  it("shows not_run evidence explicitly", () => {
    expect(formatEvidenceStatus("not_run")).toBe("Not run");
  });
  it("maps workflow states to truthful stages", () => {
    expect(getGoalStatusMeta("running")).toMatchObject({ label: "Running", stage: 2, tone: "accent" });
    expect(getGoalStatusMeta("awaiting-confirmation")).toMatchObject({ label: "Needs confirmation", stage: 1, tone: "warning" });
    expect(getGoalProgress("merged")).toBe(1);
  });
  it("keeps blocked goals in the human queue", () => {
    expect(isWaitingForPerson("blocked")).toBe(true);
    expect(isWaitingForPerson("running")).toBe(false);
  });
  it("selects an active goal before older waiting work", () => {
    const goals = [
      { id: "waiting", status: "awaiting-confirmation", createdAt: "2026-12-03T00:00:00.000Z" },
      { id: "active", status: "running", createdAt: "2026-12-01T00:00:00.000Z" },
    ];
    expect(selectCurrentGoal(goals)?.id).toBe("active");
  });
});
