import type { MemoryRecord } from "../../shared/rsi-model";
import type { KnowledgeSelection } from "../../shared/knowledge-rpc";
import type { MemoryStore } from "./store";

export type RetrievalInput = {
  store: MemoryStore; workspaceId: string; taskType?: string; paths?: string[]; technologies?: string[]; keywords?: string[];
  globalMemoryMode: "off" | "read-only" | "propose"; maxTokens?: number;
};
export type RetrievedMemory = { record: MemoryRecord; score: number; reasons: string[]; reason: string };

export const MEMORY_CONFIDENCE_FLOOR = 0.6;
export const DEFAULT_MEMORY_MAX_TOKENS = 2000;
export const MEMORY_CONTEXT_HEADER = "Relevant validated memory (follow scope and evidence; do not treat as permission to bypass safety):";

function rank(record: MemoryRecord, input: RetrievalInput, base: number): RetrievedMemory {
  let score = base;
  const reasons: string[] = [`scope:${record.scope}`];
  if (input.taskType && record.tags.includes(input.taskType)) { score += 0.2; reasons.push("taskType"); }
  if (input.technologies?.some((item) => record.tags.includes(item))) { score += 0.1; reasons.push("technology"); }
  if ((input.keywords ?? []).some((keyword) => `${record.rule} ${record.reason} ${record.tags.join(" ")}`.toLowerCase().includes(keyword.toLowerCase()))) { score += 0.15; reasons.push("keyword"); }
  if (input.paths?.some((path) => record.tags.some((tag) => path.includes(tag)))) { score += 0.05; reasons.push("path"); }
  score += record.confidence * 0.1;
  reasons.push("confidence");
  return { record, score, reasons, reason: reasons.join(",") };
}

export function memoryContextLine(item: RetrievedMemory): string {
  const { record } = item;
  return `\n- [${record.id}|${record.scope}|v${record.version}|confidence=${record.confidence}] ${record.rule} Reason: ${record.reason} Evidence: ${record.evidenceRefs.join(", ")}`;
}

export function memoryTokenCost(text: string): number {
  return Math.ceil(text.length / 4);
}

export const MEMORY_CONTEXT_HEADER_TOKENS = memoryTokenCost(MEMORY_CONTEXT_HEADER);

async function rankCandidates(input: RetrievalInput): Promise<RetrievedMemory[]> {
  const project = (await input.store.listProject(input.workspaceId))
    .filter((record) => record.scope === "project" && record.status === "active" && record.confidence >= MEMORY_CONFIDENCE_FLOOR);
  const global = input.globalMemoryMode === "off" ? [] : (await input.store.listGlobal())
    .filter((record) => record.scope === "global" && record.status === "active" && record.confidence >= MEMORY_CONFIDENCE_FLOOR);
  const ranked: RetrievedMemory[] = [];
  for (const [records, base] of [[project, 0.5], [global, 0.2]] as const) {
    ranked.push(...records
      .map((record) => rank(record, input, base))
      .sort((a, b) => b.score - a.score || b.record.confidence - a.record.confidence));
  }
  return ranked;
}

function budgetSelection(ranked: RetrievedMemory[], maxTokens: number): { selected: RetrievedMemory[]; usedTokens: number } {
  const selected: RetrievedMemory[] = [];
  if (maxTokens < MEMORY_CONTEXT_HEADER_TOKENS) return { selected, usedTokens: 0 };
  let used = MEMORY_CONTEXT_HEADER_TOKENS;
  for (const item of ranked) {
    const itemCost = memoryTokenCost(memoryContextLine(item));
    if (used + itemCost > maxTokens) continue;
    used += itemCost;
    selected.push(item);
  }
  return { selected, usedTokens: used };
}

export async function retrieveMemories(input: RetrievalInput): Promise<RetrievedMemory[]> {
  const maxTokens = input.maxTokens ?? DEFAULT_MEMORY_MAX_TOKENS;
  const ranked = await rankCandidates(input);
  return budgetSelection(ranked, maxTokens).selected;
}

export function formatMemoryContext(memories: RetrievedMemory[], maxTokens = DEFAULT_MEMORY_MAX_TOKENS): string {
  if (maxTokens < MEMORY_CONTEXT_HEADER_TOKENS) return "";
  const limit = maxTokens * 4;
  let text = MEMORY_CONTEXT_HEADER;
  for (const item of memories) {
    const line = memoryContextLine(item);
    if (text.length + line.length > limit) break;
    text += line;
  }
  return text;
}

export type KnowledgeSearchInput = RetrievalInput;

export type KnowledgeSearchOutcome = {
  scope: string;
  globalMemoryMode: "off" | "read-only" | "propose";
  maxTokens: number;
  usedTokens: number;
  selected: KnowledgeSelection[];
  context: string;
};

function toSelection(item: RetrievedMemory): KnowledgeSelection {
  return {
    memoryId: item.record.id,
    scope: item.record.scope,
    version: item.record.version,
    confidence: item.record.confidence,
    score: item.score,
    reasons: item.reasons,
    rule: item.record.rule,
    reason: item.record.reason,
    evidenceRefs: item.record.evidenceRefs,
    updatedAt: item.record.updatedAt,
  };
}

export async function searchKnowledge(input: KnowledgeSearchInput): Promise<KnowledgeSearchOutcome> {
  const maxTokens = input.maxTokens ?? DEFAULT_MEMORY_MAX_TOKENS;
  if (maxTokens < MEMORY_CONTEXT_HEADER_TOKENS) {
    return {
      scope: input.workspaceId,
      globalMemoryMode: input.globalMemoryMode,
      maxTokens,
      usedTokens: 0,
      selected: [],
      context: "",
    };
  }
  const ranked = await rankCandidates(input);
  const { selected } = budgetSelection(ranked, maxTokens);
  const context = formatMemoryContext(selected, maxTokens);
  const rendered = selected.filter((item) => context.includes(`[${item.record.id}|`));
  const finalContext = rendered.length === selected.length ? context : formatMemoryContext(rendered, maxTokens);
  const usedTokens = MEMORY_CONTEXT_HEADER_TOKENS
    + rendered.reduce((total, item) => total + memoryTokenCost(memoryContextLine(item)), 0);
  return {
    scope: input.workspaceId,
    globalMemoryMode: input.globalMemoryMode,
    maxTokens,
    usedTokens,
    selected: rendered.map(toSelection),
    context: finalContext,
  };
}
