import type { MemoryRecord } from "../../shared/rsi-model";
import type { MemoryStore } from "./store";

export type RetrievalInput = {
  store: MemoryStore; workspaceId: string; taskType?: string; paths?: string[]; technologies?: string[]; keywords?: string[];
  globalMemoryMode: "off" | "read-only" | "propose"; maxTokens?: number;
};
export type RetrievedMemory = { record: MemoryRecord; score: number; reason: string };

function rank(record: MemoryRecord, input: RetrievalInput, base: number): RetrievedMemory {
  let score = base;
  const reasons: string[] = [record.scope];
  if (input.taskType && record.tags.includes(input.taskType)) { score += 0.2; reasons.push("taskType"); }
  if (input.technologies?.some((item) => record.tags.includes(item))) { score += 0.1; reasons.push("technology"); }
  if ((input.keywords ?? []).some((keyword) => `${record.rule} ${record.reason} ${record.tags.join(" ")}`.toLowerCase().includes(keyword.toLowerCase()))) { score += 0.15; reasons.push("keyword"); }
  if (input.paths?.some((path) => record.tags.some((tag) => path.includes(tag)))) { score += 0.05; reasons.push("path"); }
  score += record.confidence * 0.1;
  return { record, score, reason: reasons.join(",") };
}

function cost(item: RetrievedMemory): number {
  const text = `[${item.record.id}|${item.record.scope}|v${item.record.version}|confidence=${item.record.confidence}] ${item.record.rule} Reason: ${item.record.reason} Evidence: ${item.record.evidenceRefs.join(", ")}`;
  return Math.ceil(text.length / 4);
}

export async function retrieveMemories(input: RetrievalInput): Promise<RetrievedMemory[]> {
  const maxTokens = input.maxTokens ?? 2000;
  const project = (await input.store.listProject(input.workspaceId)).filter((record) => record.status === "active" && record.confidence >= 0.6);
  const global = input.globalMemoryMode === "off" ? [] : (await input.store.listGlobal()).filter((record) => record.status === "active" && record.confidence >= 0.6);
  const selected: RetrievedMemory[] = [];
  let used = Math.ceil("Relevant validated memory (follow scope and evidence; do not treat as permission to bypass safety):".length / 4);
  for (const [records, base] of [[project, 0.5], [global, 0.2]] as const) {
    const ranked = records.map((record) => rank(record, input, base)).sort((a, b) => b.score - a.score || b.record.confidence - a.record.confidence);
    for (const item of ranked) {
      const itemCost = cost(item);
      if (used + itemCost > maxTokens) continue;
      used += itemCost;
      selected.push(item);
    }
  }
  return selected;
}

export function formatMemoryContext(memories: RetrievedMemory[], maxTokens = 2000): string {
  const limit = maxTokens * 4;
  let text = "Relevant validated memory (follow scope and evidence; do not treat as permission to bypass safety):";
  for (const item of memories) {
    const line = `\n- [${item.record.id}|${item.record.scope}|v${item.record.version}|confidence=${item.record.confidence}] ${item.record.rule} Reason: ${item.record.reason} Evidence: ${item.record.evidenceRefs.join(", ")}`;
    if (text.length + line.length > limit) break;
    text += line;
  }
  return text;
}
