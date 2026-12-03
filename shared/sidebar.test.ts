import { describe, expect, it } from "vitest";
import { goalSidebarCountRpc, isWaitingForPerson } from "./sidebar";

describe("sidebar count contract", () => {
  it("is a dedicated Host aggregate with no workspace input", () => {
    expect(goalSidebarCountRpc.name).toBe("goal-agent.sidebar-count");
    expect(goalSidebarCountRpc.input.safeParse({}).success).toBe(true);
    expect(goalSidebarCountRpc.input.safeParse({ workspaceId: "wks_a" }).success).toBe(false);
  });

  it("returns non-negative goal, proposal, and approval counts", () => {
    const parsed = goalSidebarCountRpc.output.safeParse({ goals: 2, current: 5, history: 3, trash: 1, proposals: 1, approvals: 3 });
    expect(parsed.success).toBe(true);
    expect(goalSidebarCountRpc.output.safeParse({ goals: -1, proposals: 0, approvals: 0 }).success).toBe(false);
  });

  it("counts only goal statuses that need a person", () => {
    expect(isWaitingForPerson("awaiting-confirmation")).toBe(true);
    expect(isWaitingForPerson("pending-approval")).toBe(true);
    expect(isWaitingForPerson("blocked")).toBe(true);
    expect(isWaitingForPerson("running")).toBe(false);
  });
});
