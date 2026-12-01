import { describe, expect, it } from "vitest";
import { canDecideOpportunity, formatMemoryScope, formatOpportunityStatus } from "./rsi-view";

describe("RSI view helpers", () => {
  it("shows duplicate and invalid states explicitly", () => {
    expect(formatOpportunityStatus("duplicate")).toBe("Duplicate");
    expect(formatOpportunityStatus("invalid")).toBe("Invalid");
  });
  it("only allows decisions on proposed or deferred opportunities", () => {
    expect(canDecideOpportunity("proposed")).toBe(true);
    expect(canDecideOpportunity("deferred")).toBe(true);
    expect(canDecideOpportunity("approved")).toBe(true);
    expect(canDecideOpportunity("merged")).toBe(false);
  });
  it("formats memory scope for display", () => {
    expect(formatMemoryScope("global-candidate")).toBe("Global candidate");
  });
});
