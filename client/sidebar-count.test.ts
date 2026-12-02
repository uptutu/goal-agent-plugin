import { describe, expect, it } from "vitest";
import { sidebarBadgeCount } from "./sidebar-count";

describe("sidebarBadgeCount", () => {
  it("sums the Host aggregate's actionable goal, proposal, and approval counts", () => {
    expect(sidebarBadgeCount({ goals: 2, proposals: 1, approvals: 3 })).toBe(6);
  });

  it("shows no badge while the aggregate is unavailable", () => {
    expect(sidebarBadgeCount(undefined)).toBe(0);
  });
});
