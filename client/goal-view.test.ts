import { describe, expect, it, vi } from "vitest";
import { canConfirm, cancellationDisplayState, executionStepLabel, formatEvidenceStatus, getGoalProgress, getGoalStatusMeta, isWaitingForPerson, selectCurrentGoal } from "./goal-view";

describe("goal view helpers", () => {
  it("shows confirmation only while awaiting confirmation", () => {
    expect(canConfirm({ status: "awaiting-confirmation" })).toBe(true);
    expect(canConfirm({ status: "running" })).toBe(false);
  });
  it("shows not_run evidence explicitly", () => {
    expect(formatEvidenceStatus("not_run")).toBe("Not run");
  });
  it("uses a safe translated label for unknown execution stages", () => {
    const translate = vi.fn((key: string) => key === "goals.executionStageUnknown" ? "Execution stage not recorded" : key);
    expect(executionStepLabel("worker-internal-phase-17", translate as never)).toBe("Execution stage not recorded");
    expect(translate).toHaveBeenCalledWith("goals.executionStageUnknown");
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
  it("excludes archived and deleted goals from current selection", () => {
    const goals = [
      { id: "archived", status: "running", createdAt: "2026-12-03T00:00:00.000Z", archivedAt: "2026-12-03T00:00:00.000Z" },
      { id: "deleted", status: "running", createdAt: "2026-12-03T00:00:00.000Z", deletedAt: "2026-12-03T00:00:00.000Z" },
      { id: "current", status: "running", createdAt: "2026-12-02T00:00:00.000Z" },
    ];
    expect(selectCurrentGoal(goals)?.id).toBe("current");
  });
  it("does not report paused or canceled goals as progressed", () => {
    expect(getGoalProgress("paused")).toBe(0);
    expect(getGoalProgress("canceled")).toBe(0);
  });
  it("keeps cancellation pending until the latest run records its finish", () => {
    expect(cancellationDisplayState("canceled", { finishedAt: null })).toBe("stopping");
    expect(cancellationDisplayState("canceled", { finishedAt: "2026-12-03T01:00:00.000Z" })).toBe("stopped");
    expect(cancellationDisplayState("canceled", null)).toBe("stopped");
    expect(cancellationDisplayState("running", { finishedAt: null })).toBeNull();
  });
});
