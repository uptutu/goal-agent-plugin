import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

import { ProjectScopeSchema } from "./project";
import { MemoryScopeSchema } from "./rsi-model";

export const KNOWLEDGE_DEFAULT_MAX_TOKENS = 2000;
export const KNOWLEDGE_MAX_MAX_TOKENS = 8000;
export const KNOWLEDGE_MAX_FILTER_ITEMS = 20;

const filterItem = (max: number) => z.string().trim().min(1).max(max);

export const KnowledgeSearchInputSchema = z.object({
  workspaceId: ProjectScopeSchema,
  taskType: filterItem(64).optional(),
  paths: z.array(filterItem(256)).max(KNOWLEDGE_MAX_FILTER_ITEMS).optional(),
  technologies: z.array(filterItem(64)).max(KNOWLEDGE_MAX_FILTER_ITEMS).optional(),
  keywords: z.array(filterItem(64)).max(KNOWLEDGE_MAX_FILTER_ITEMS).optional(),
  maxTokens: z.number().int().min(1).max(KNOWLEDGE_MAX_MAX_TOKENS).optional(),
});
export type KnowledgeSearchInput = z.infer<typeof KnowledgeSearchInputSchema>;

export const KnowledgeSelectionSchema = z.object({
  memoryId: z.string().min(1),
  scope: MemoryScopeSchema,
  version: z.number().int().positive(),
  confidence: z.number().min(0).max(1),
  score: z.number(),
  reasons: z.array(z.string()).min(1),
  rule: z.string().min(1),
  reason: z.string().min(1),
  evidenceRefs: z.array(z.string()),
  updatedAt: z.string().min(1),
});
export type KnowledgeSelection = z.infer<typeof KnowledgeSelectionSchema>;

export const KnowledgeSearchResultSchema = z.object({
  scope: ProjectScopeSchema,
  globalMemoryMode: z.enum(["off", "read-only", "propose"]),
  maxTokens: z.number().int().positive(),
  usedTokens: z.number().int().nonnegative(),
  selected: z.array(KnowledgeSelectionSchema),
  context: z.string(),
});
export type KnowledgeSearchResult = z.infer<typeof KnowledgeSearchResultSchema>;

export const KnowledgeMemoryDecisionInputSchema = z.object({
  workspaceId: ProjectScopeSchema,
  memoryId: z.string().trim().min(1),
  expectedVersion: z.number().int().positive(),
  decision: z.enum(["activate", "deprecate"]),
  reason: z.string().trim().min(1).max(2000),
});
export type KnowledgeMemoryDecisionInput = z.infer<typeof KnowledgeMemoryDecisionInputSchema>;

export const KnowledgeMemoryDecisionResultSchema = z.object({
  memoryId: z.string().min(1),
  scope: MemoryScopeSchema,
  decision: z.enum(["activate", "deprecate"]),
  status: z.enum(["active", "deprecated"]),
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  updatedAt: z.string().min(1),
});
export type KnowledgeMemoryDecisionResult = z.infer<typeof KnowledgeMemoryDecisionResultSchema>;

export const knowledgeSearchRpc = defineRpc({
  name: "goal-agent.knowledge.search",
  input: KnowledgeSearchInputSchema,
  output: KnowledgeSearchResultSchema,
});

export const knowledgeMemoryDecisionRpc = defineRpc({
  name: "goal-agent.knowledge.memory.decision",
  input: KnowledgeMemoryDecisionInputSchema,
  output: KnowledgeMemoryDecisionResultSchema,
});
