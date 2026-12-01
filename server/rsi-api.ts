import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PolicySuggestion, SkillProposal, RsiOpportunity } from "../shared/rsi-model";
import type { GoalRecord } from "../shared/model";
import type { RsiTrigger } from "../shared/rsi-model";
import { DomainError } from "./errors";
import type { MemoryStore } from "./memory/store";
import { purgeMemory } from "./memory/promotion";
import type { OpportunityService } from "./rsi/opportunities";
import { StateStore } from "./state/store";
import { rsiMemoryCaptureRpc, rsiMemoryPurgeRpc, rsiOpportunityDecisionRpc, rsiPolicySuggestionDecisionRpc, rsiScanNowRpc, rsiSkillDecisionRpc } from "../shared/rsi-rpc";

export type RsiApiServices = {
  store: StateStore; opportunities: OpportunityService; memoryStore: MemoryStore;
  scanNow: (trigger: RsiTrigger) => Promise<unknown>;
  executeOpportunity: (opportunity: RsiOpportunity) => Promise<GoalRecord>;
  captureCorrection: (input: { projectId: string; text: string; goalId?: string }) => Promise<unknown>;
};

async function audit(store: StateStore, action: string, result: string, details: Record<string, unknown> = {}) {
  await store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "paseo-client", action, result, details });
}

export async function opportunityDecision(input: { store: StateStore; opportunities: OpportunityService; opportunityId: string; decision: "approve" | "reject" | "defer"; reason: string; executeOpportunity?: (opportunity: RsiOpportunity) => Promise<GoalRecord> }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  const opportunity = input.decision === "approve"
    ? await input.opportunities.transition(input.opportunityId, { type: "approve", actor: "paseo-client", reason: input.reason }, "paseo-client")
    : input.decision === "reject"
      ? await input.opportunities.transition(input.opportunityId, { type: "reject", reason: input.reason }, "paseo-client")
      : await input.opportunities.transition(input.opportunityId, { type: "defer", reason: input.reason }, "paseo-client");
  const goal = input.decision === "approve" && input.executeOpportunity ? await input.executeOpportunity(opportunity) : null;
  await audit(input.store, "rsi.opportunity.decision", input.decision, { opportunityId: opportunity.id, reason: input.reason, goalId: goal?.id });
  return opportunity;
}

export async function memoryPurge(input: { store: StateStore; memoryStore: MemoryStore; memoryId: string; reason: string }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A deletion reason is required");
  const memory = await input.memoryStore.read(input.memoryId);
  if (!memory) throw new DomainError("NOT_FOUND", `Memory not found: ${input.memoryId}`);
  await purgeMemory({ store: input.memoryStore, memory, actor: "paseo-client", reason: input.reason });
  await audit(input.store, "rsi.memory.purge", "purged", { memoryId: memory.id });
  return { ok: true };
}

export async function skillDecision(input: { store: StateStore; skillId: string; decision: "approve" | "reject"; reason: string }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  const skill = await input.store.read<SkillProposal>("skill-proposals", input.skillId);
  if (!skill) throw new DomainError("NOT_FOUND", `Skill proposal not found: ${input.skillId}`);
  const next = { ...skill, status: input.decision === "approve" ? "approved" as const : "rejected" as const, updatedAt: new Date().toISOString() };
  await input.store.write("skill-proposals", skill.id, next);
  await audit(input.store, "rsi.skill.decision", input.decision, { skillId: skill.id, reason: input.reason });
  return next;
}

export async function policySuggestionDecision(input: { store: StateStore; suggestionId: string; decision: "approve" | "reject"; reason: string }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  const suggestion = await input.store.read<PolicySuggestion>("policy-suggestions", input.suggestionId);
  if (!suggestion) throw new DomainError("NOT_FOUND", `Policy suggestion not found: ${input.suggestionId}`);
  const next = { ...suggestion, status: input.decision === "approve" ? "approved" as const : "rejected" as const, updatedAt: new Date().toISOString() };
  await input.store.write("policy-suggestions", suggestion.id, next);
  await audit(input.store, "rsi.policy-suggestion.decision", input.decision, { suggestionId: suggestion.id, reason: input.reason });
  return next;
}

export function registerRsiApi(server: PluginServerContext, services: RsiApiServices) {
  server.handle(rsiScanNowRpc, async (input) => {
    const result = await services.scanNow(input.trigger);
    await audit(services.store, "rsi.scan-now", "ok", { trigger: input.trigger });
    return result;
  });
  server.handle(rsiOpportunityDecisionRpc, async (input) => opportunityDecision({ store: services.store, opportunities: services.opportunities, executeOpportunity: services.executeOpportunity, ...input }));
  server.handle(rsiMemoryCaptureRpc, async (input) => {
    const result = await services.captureCorrection(input);
    await audit(services.store, "rsi.memory.capture-correction", "ok", { projectId: input.projectId, goalId: input.goalId });
    return result;
  });
  server.handle(rsiMemoryPurgeRpc, async (input) => memoryPurge({ store: services.store, memoryStore: services.memoryStore, ...input }));
  server.handle(rsiSkillDecisionRpc, async (input) => skillDecision({ store: services.store, ...input }));
  server.handle(rsiPolicySuggestionDecisionRpc, async (input) => policySuggestionDecision({ store: services.store, ...input }));
}
