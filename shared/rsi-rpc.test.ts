import { describe, expect, it } from "vitest";
import {
  rsiMemoryCaptureRpc,
  rsiMemoryPurgeRpc,
  rsiOpportunityDecisionRpc,
  rsiPolicySuggestionDecisionRpc,
  rsiScanNowRpc,
  rsiSkillDecisionRpc,
} from "./rsi-rpc";

type RpcLike = { name: string; input: { safeParse: (value: unknown) => { success: boolean } } };

describe("RSI RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [rsiScanNowRpc, rsiOpportunityDecisionRpc, rsiMemoryCaptureRpc, rsiMemoryPurgeRpc, rsiSkillDecisionRpc, rsiPolicySuggestionDecisionRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("requires workspaceId on every RSI RPC", () => {
    const cases: Array<[RpcLike, Record<string, unknown>]> = [
      [rsiScanNowRpc, { trigger: "manual" }],
      [rsiOpportunityDecisionRpc, { opportunityId: "o1", decision: "reject", reason: "not aligned" }],
      [rsiMemoryCaptureRpc, { text: "correction" }],
      [rsiMemoryPurgeRpc, { memoryId: "m1", memoryScope: "project", reason: "cleanup" }],
      [rsiSkillDecisionRpc, { skillId: "s1", decision: "approve", reason: "ok" }],
      [rsiPolicySuggestionDecisionRpc, { suggestionId: "ps1", decision: "reject", reason: "no" }],
    ];
    for (const [rpc, input] of cases) {
      expect(rpc.input.safeParse(input).success, `${rpc.name} must reject input without workspaceId`).toBe(false);
    }
  });

  it("no longer accepts projectId on memory capture", () => {
    expect(rsiMemoryCaptureRpc.input.safeParse({ projectId: "project_1", text: "correction" }).success).toBe(false);
  });

  it("accepts workspace-scoped RSI inputs", () => {
    expect(rsiScanNowRpc.input.safeParse({ workspaceId: "wks_a", trigger: "manual" }).success).toBe(true);
    expect(rsiScanNowRpc.input.safeParse({ workspaceId: "wks_a" }).success).toBe(true);
    expect(rsiOpportunityDecisionRpc.input.safeParse({ workspaceId: "wks_a", opportunityId: "o1", decision: "approve", reason: "aligned" }).success).toBe(true);
    expect(rsiMemoryCaptureRpc.input.safeParse({ workspaceId: "wks_a", text: "correction", goalId: "goal_1" }).success).toBe(true);
    expect(rsiMemoryPurgeRpc.input.safeParse({ workspaceId: "wks_a", memoryId: "m1", memoryScope: "project", reason: "confirmed cleanup" }).success).toBe(true);
    expect(rsiMemoryPurgeRpc.input.safeParse({ workspaceId: "wks_a", memoryId: "m1", reason: "confirmed cleanup" }).success).toBe(false);
    expect(rsiSkillDecisionRpc.input.safeParse({ workspaceId: "wks_a", skillId: "s1", decision: "reject", reason: "no" }).success).toBe(true);
    expect(rsiPolicySuggestionDecisionRpc.input.safeParse({ workspaceId: "wks_a", suggestionId: "ps1", decision: "approve", reason: "yes" }).success).toBe(true);
  });
});
