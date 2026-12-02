import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { PolicySuggestion, SkillProposal, RsiOpportunity, RsiReport } from "../shared/rsi-model";
import type { GoalRecord } from "../shared/model";
import type { MemoryScope, RsiTrigger } from "../shared/rsi-model";
import { memoryOwnerId, rsiOwnerId } from "../shared/rsi-model";
import { DomainError } from "./errors";
import type { MemoryStore } from "./memory/store";
import { purgeMemory } from "./memory/promotion";
import type { OpportunityService } from "./rsi/opportunities";
import type { CoordinatorResult } from "./rsi/coordinator";
import { StateStore } from "./state/store";
import { rsiMemoryCaptureRpc, rsiMemoryPurgeRpc, rsiOpportunityDecisionRpc, rsiPolicySuggestionDecisionRpc, rsiScanNowRpc, rsiSkillDecisionRpc } from "../shared/rsi-rpc";

export type RsiApiServices = {
  store: StateStore; opportunities: OpportunityService; memoryStore: MemoryStore;
  /** Runs a manual scan against the selected Workspace; unknown Workspaces fail as NOT_FOUND. */
  scanNow: (workspaceId: string, trigger: RsiTrigger) => Promise<CoordinatorResult<RsiReport>>;
  /**
   * Hands an approved opportunity to execution. The implementation applies the same
   * active-Workspace gate as Goal creation, using the opportunity's own Workspace owner.
   */
  executeOpportunity: (opportunity: RsiOpportunity) => Promise<GoalRecord>;
  captureCorrection: (input: { workspaceId: string; text: string; goalId?: string }) => Promise<unknown>;
  /**
   * Gate for new work: rejects paused and non-active Workspaces (controller ruling). Approving an
   * opportunity starts a Goal, so it passes this gate before the opportunity is transitioned.
   */
  requireActiveProject: (workspaceId: string) => Promise<unknown>;
  validateOpportunity?: (opportunity: RsiOpportunity) => Promise<void>;
};

async function audit(store: StateStore, action: string, result: string, details: Record<string, unknown> = {}) {
  await store.appendEvent({ schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "paseo-client", action, result, details });
}

/**
 * Owner proof for Workspace-scoped RSI objects. Only an explicit `workspaceId` counts; unmapped
 * legacy `projectId` records are ownerless. A missing record and a record owned by another
 * Workspace both fail as NOT_FOUND so existence never leaks across Workspaces.
 */
function requireOwned(owner: string | undefined, workspaceId: string, kind: string, id: string): void {
  if (owner !== workspaceId) throw new DomainError("NOT_FOUND", `${kind} not found: ${id}`);
}

/**
 * `requireActiveWorkspace` is mandatory: approving an opportunity starts new work, and an optional
 * gate would silently un-gate every caller that forgot to pass it.
 */
export async function opportunityDecision(input: { store: StateStore; opportunities: OpportunityService; workspaceId: string; opportunityId: string; decision: "approve" | "reject" | "defer"; reason: string; requireActiveProject: (workspaceId: string) => Promise<unknown>; validateOpportunity?: RsiApiServices["validateOpportunity"]; executeOpportunity?: (opportunity: RsiOpportunity) => Promise<GoalRecord> }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  const owned = await input.opportunities.get(input.opportunityId);
  requireOwned(rsiOwnerId(owned), input.workspaceId, "Opportunity", input.opportunityId);
  // Approval starts new work, so it passes the same paused/non-active gate as Goal creation —
  // before the transition, so a blocked Workspace never leaves a half-approved record behind.
  // Reject and defer are recovery actions and stay available on a paused Workspace.
  if (input.decision === "approve") {
    await input.requireActiveProject(input.workspaceId);
    await input.validateOpportunity?.(owned);
  }
  const opportunity = input.decision === "approve"
    ? await input.opportunities.transition(input.opportunityId, { type: "approve", actor: "paseo-client", reason: input.reason }, "paseo-client", owned)
    : input.decision === "reject"
      ? await input.opportunities.transition(input.opportunityId, { type: "reject", reason: input.reason }, "paseo-client")
      : await input.opportunities.transition(input.opportunityId, { type: "defer", reason: input.reason }, "paseo-client");
  const goal = input.decision === "approve" && input.executeOpportunity ? await input.executeOpportunity(opportunity) : null;
  await audit(input.store, "rsi.opportunity.decision", input.decision, { workspaceId: input.workspaceId, opportunityId: opportunity.id, reason: input.reason, goalId: goal?.id });
  return goal ? input.opportunities.get(opportunity.id) : opportunity;
}

/**
 * Purge is permanent and always needs an explicit reason. Project memory must be owned by the
 * requesting Workspace; global memory is Host-level and may be purged from any Workspace (the
 * client already confirmed destructively), with the same reason requirement.
 *
 * Audit scope matters here. `details.workspaceId` is the one field `server/snapshot.ts` and
 * `NightlyRunner` read as an event's *owner*, so recording the requesting Workspace there for a
 * global purge would claim that Workspace owned a Host-level memory — and file the event into its
 * history. A global purge therefore records `requestedFromWorkspaceId` instead, which is attribution
 * rather than ownership, and both branches state `memoryScope` so the audit says what was purged.
 */
export async function memoryPurge(input: { store: StateStore; memoryStore: MemoryStore; workspaceId: string; memoryId: string; memoryScope: MemoryScope; reason: string }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A deletion reason is required");
  const memory = await input.memoryStore.read(input.memoryId, input.memoryScope);
  if (!memory) throw new DomainError("NOT_FOUND", `Memory not found: ${input.memoryId}`);
  const global = memory.scope === "global";
  if (!global) requireOwned(memoryOwnerId(memory), input.workspaceId, "Memory", input.memoryId);
  await purgeMemory({ store: input.memoryStore, memory, actor: "paseo-client", reason: input.reason });
  await audit(input.store, "rsi.memory.purge", "purged", {
    ...(global ? { requestedFromWorkspaceId: input.workspaceId } : { workspaceId: input.workspaceId }),
    memoryScope: memory.scope,
    memoryId: memory.id,
  });
  return { ok: true };
}

export async function skillDecision(input: { store: StateStore; workspaceId: string; skillId: string; decision: "approve" | "reject"; reason: string }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  const skill = await input.store.read<SkillProposal>("skill-proposals", input.skillId);
  if (!skill) throw new DomainError("NOT_FOUND", `Skill proposal not found: ${input.skillId}`);
  requireOwned(rsiOwnerId(skill), input.workspaceId, "Skill proposal", input.skillId);
  const next = { ...skill, status: input.decision === "approve" ? "approved" as const : "rejected" as const, updatedAt: new Date().toISOString() };
  await input.store.write("skill-proposals", skill.id, next);
  await audit(input.store, "rsi.skill.decision", input.decision, { workspaceId: input.workspaceId, skillId: skill.id, reason: input.reason });
  return next;
}

export async function policySuggestionDecision(input: { store: StateStore; workspaceId: string; suggestionId: string; decision: "approve" | "reject"; reason: string }) {
  if (!input.reason.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  const suggestion = await input.store.read<PolicySuggestion>("policy-suggestions", input.suggestionId);
  if (!suggestion) throw new DomainError("NOT_FOUND", `Policy suggestion not found: ${input.suggestionId}`);
  requireOwned(rsiOwnerId(suggestion), input.workspaceId, "Policy suggestion", input.suggestionId);
  const next = { ...suggestion, status: input.decision === "approve" ? "approved" as const : "rejected" as const, updatedAt: new Date().toISOString() };
  await input.store.write("policy-suggestions", suggestion.id, next);
  await audit(input.store, "rsi.policy-suggestion.decision", input.decision, { workspaceId: input.workspaceId, suggestionId: suggestion.id, reason: input.reason });
  return next;
}

export function registerRsiApi(server: PluginServerContext, services: (context: PluginHandlerContext) => Promise<RsiApiServices>) {
  server.handle(rsiScanNowRpc, async (input, context) => {
    const resolved = await services(context);
    const result = await resolved.scanNow(input.workspaceId, input.trigger);
    const status = result.status === "completed" ? result.report.status : result.status;
    await audit(resolved.store, "rsi.scan-now", status === "complete" ? "ok" : status, {
      workspaceId: input.workspaceId, trigger: input.trigger,
      ...(result.status === "completed" ? { reportId: result.report.id } : {}),
    });
    return result;
  });
  server.handle(rsiOpportunityDecisionRpc, async (input, context) => {
    const resolved = await services(context);
    return opportunityDecision({ store: resolved.store, opportunities: resolved.opportunities, executeOpportunity: resolved.executeOpportunity, requireActiveProject: resolved.requireActiveProject, validateOpportunity: resolved.validateOpportunity, ...input });
  });
  server.handle(rsiMemoryCaptureRpc, async (input, context) => {
    const resolved = await services(context);
    const result = await resolved.captureCorrection(input);
    await audit(resolved.store, "rsi.memory.capture-correction", "ok", { workspaceId: input.workspaceId, goalId: input.goalId });
    return result;
  });
  server.handle(rsiMemoryPurgeRpc, async (input, context) => {
    const resolved = await services(context);
    return memoryPurge({ store: resolved.store, memoryStore: resolved.memoryStore, ...input });
  });
  server.handle(rsiSkillDecisionRpc, async (input, context) => {
    const resolved = await services(context);
    return skillDecision({ store: resolved.store, ...input });
  });
  server.handle(rsiPolicySuggestionDecisionRpc, async (input, context) => {
    const resolved = await services(context);
    return policySuggestionDecision({ store: resolved.store, ...input });
  });
}
