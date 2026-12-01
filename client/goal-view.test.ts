import { describe, expect, it } from "vitest";
import { canConfirm, formatEvidenceStatus } from "./goal-view";

describe("goal view helpers", () => {
  it("shows confirmation only while awaiting confirmation", () => {
    expect(canConfirm({ status: "awaiting-confirmation" })).toBe(true);
    expect(canConfirm({ status: "running" })).toBe(false);
  });
  it("shows not_run evidence explicitly", () => {
    expect(formatEvidenceStatus("not_run")).toBe("Not run");
  });
});
