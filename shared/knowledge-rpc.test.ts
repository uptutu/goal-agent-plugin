import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_MAX_FILTER_ITEMS,
  KNOWLEDGE_MAX_MAX_TOKENS,
  knowledgeMemoryDecisionRpc,
  knowledgeSearchRpc,
} from "./knowledge-rpc";

describe("knowledge RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [knowledgeSearchRpc, knowledgeMemoryDecisionRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("requires a Project scope on both RPCs", () => {
    expect(knowledgeSearchRpc.input.safeParse({}).success).toBe(false);
    expect(knowledgeMemoryDecisionRpc.input.safeParse({}).success).toBe(false);
  });

  it("rejects a real Workspace ID where a Project scope is required", () => {
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "wks_a" }).success).toBe(false);
    expect(knowledgeMemoryDecisionRpc.input.safeParse({
      workspaceId: "wks_a", memoryId: "m1", expectedVersion: 1, decision: "activate", reason: "ok",
    }).success).toBe(false);
  });

  it("accepts scoped search input", () => {
    const parsed = knowledgeSearchRpc.input.safeParse({
      workspaceId: "project:v1:proj_1", taskType: "debug", paths: ["server/memory"],
      technologies: ["typescript"], keywords: ["regression"], maxTokens: 500,
    });
    expect(parsed.success).toBe(true);
  });

  it("bounds the search budget", () => {
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "project:v1:proj_1", maxTokens: KNOWLEDGE_MAX_MAX_TOKENS + 1 }).success).toBe(false);
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "project:v1:proj_1", maxTokens: 0 }).success).toBe(false);
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "project:v1:proj_1", maxTokens: 12.5 }).success).toBe(false);
  });

  it("bounds the filter lists", () => {
    const keywords = Array.from({ length: KNOWLEDGE_MAX_FILTER_ITEMS + 1 }, (_, index) => `k${index}`);
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "project:v1:proj_1", keywords }).success).toBe(false);
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "project:v1:proj_1", keywords: keywords.slice(0, KNOWLEDGE_MAX_FILTER_ITEMS) }).success).toBe(true);
    expect(knowledgeSearchRpc.input.safeParse({ workspaceId: "project:v1:proj_1", taskType: "   " }).success).toBe(false);
  });

  it("requires a reason and a version on a decision", () => {
    const base = { workspaceId: "project:v1:proj_1", memoryId: "m1", decision: "activate" };
    expect(knowledgeMemoryDecisionRpc.input.safeParse({ ...base, reason: "Reviewed" }).success).toBe(false);
    expect(knowledgeMemoryDecisionRpc.input.safeParse({ ...base, expectedVersion: 1 }).success).toBe(false);
    expect(knowledgeMemoryDecisionRpc.input.safeParse({ ...base, expectedVersion: 1, reason: "Reviewed" }).success).toBe(true);
    expect(knowledgeMemoryDecisionRpc.input.safeParse({ ...base, expectedVersion: 0, reason: "Reviewed" }).success).toBe(false);
  });

  it("rejects an unknown decision", () => {
    expect(knowledgeMemoryDecisionRpc.input.safeParse({
      workspaceId: "project:v1:proj_1", memoryId: "m1", expectedVersion: 1, decision: "delete", reason: "Reviewed",
    }).success).toBe(false);
  });

  it("parses a search result", () => {
    const parsed = knowledgeSearchRpc.output.safeParse({
      scope: "project:v1:proj_1",
      globalMemoryMode: "read-only",
      maxTokens: 500,
      usedTokens: 42,
      selected: [{
        memoryId: "m1", scope: "project", version: 1, confidence: 0.9, score: 0.8,
        reasons: ["scope:project", "taskType"], rule: "Run the test", reason: "Missing verification",
        evidenceRefs: ["test:1"], updatedAt: "2026-12-03T00:00:00.000Z",
      }],
      context: "Relevant validated memory",
    });
    expect(parsed.success).toBe(true);
  });
});
