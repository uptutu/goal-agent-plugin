import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

import { knowledgeMemoryDecisionRpc, knowledgeSearchRpc, KNOWLEDGE_DEFAULT_MAX_TOKENS } from "../shared/knowledge-rpc";
import { decideMemory } from "./memory/decision";
import { searchKnowledge } from "./memory/retrieval";
import type { MemoryStore } from "./memory/store";
import type { StateStore } from "./state/store";

export type KnowledgeApiServices = {
  store: StateStore;
  memoryStore: MemoryStore;
  globalMemoryMode: "off" | "read-only" | "propose";
  assertCanActivate?: (workspaceId: string) => Promise<void>;
};

export type KnowledgeApiResolver = (context: PluginHandlerContext) => Promise<KnowledgeApiServices>;

export function registerKnowledgeApi(server: PluginServerContext, services: KnowledgeApiServices | KnowledgeApiResolver) {
  const resolve: KnowledgeApiResolver = typeof services === "function" ? services : async () => services;

  server.handle(knowledgeSearchRpc, async (input, context) => {
    const resolved = await resolve(context);
    return searchKnowledge({
      store: resolved.memoryStore,
      workspaceId: input.workspaceId,
      taskType: input.taskType,
      paths: input.paths,
      technologies: input.technologies,
      keywords: input.keywords,
      globalMemoryMode: resolved.globalMemoryMode,
      maxTokens: input.maxTokens ?? KNOWLEDGE_DEFAULT_MAX_TOKENS,
    });
  });

  server.handle(knowledgeMemoryDecisionRpc, async (input, context) => {
    const resolved = await resolve(context);
    return decideMemory({
      store: resolved.store,
      assertCanActivate: resolved.assertCanActivate,
      workspaceId: input.workspaceId,
      memoryId: input.memoryId,
      expectedVersion: input.expectedVersion,
      decision: input.decision,
      reason: input.reason,
    });
  });
}
