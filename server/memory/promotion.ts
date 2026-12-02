import { memoryOwnerId, type MemoryRecord } from "../../shared/rsi-model";
import { MemoryStore } from "./store";

export type PromotionDecision = { allowed: true; reason: string } | { allowed: false; reason: string };

export function detectSensitiveData(text: string): string[] {
  const findings: string[] = [];
  if (/\b(token|secret|password|api[_-]?key|authorization|cookie|bearer)\b\s*[:=]?\s*[A-Za-z0-9._~+/-]{8,}/i.test(text) || /-----BEGIN [^-]*PRIVATE KEY-----/.test(text)) findings.push("credential");
  if (/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(text)) findings.push("email");
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(text) || /(?:\/home\/|\/Users\/|[A-Z]:\\Users\\)/.test(text) || /https?:\/\/[^\s]*(?:internal|corp|local)/i.test(text)) findings.push("private-path");
  return findings;
}

export function evaluatePromotion(memory: MemoryRecord): PromotionDecision {
  if (memory.status === "conflicted") return { allowed: false, reason: "Conflicted memory requires review" };
  if (new Set(memory.projects).size < 2) return { allowed: false, reason: "Global memory requires at least two Workspaces" };
  if (new Set(memory.seenDates).size < 3) return { allowed: false, reason: "Global memory requires three distinct dates" };
  if (!memory.evidenceRefs.length || !memory.fixRefs.length) return { allowed: false, reason: "Global memory requires evidence and fix references" };
  const sensitive = detectSensitiveData(JSON.stringify(memory));
  if (sensitive.length) return { allowed: false, reason: `Sensitive data detected: ${sensitive.join(", ")}` };
  return { allowed: true, reason: "Memory meets cross-Workspace promotion thresholds" };
}

function normalize(text: string): string[] { return [...new Set(text.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter((item) => item.length > 2))]; }

export async function findGlobalConflict(store: MemoryStore, memory: MemoryRecord): Promise<MemoryRecord | null> {
  const left = normalize(`${memory.rule} ${memory.reason}`);
  for (const existing of await store.listGlobal()) {
    if (existing.status !== "active") continue;
    const right = normalize(`${existing.rule} ${existing.reason}`);
    const union = new Set([...left, ...right]);
    const score = union.size ? [...left].filter((item) => right.includes(item)).length / union.size : 0;
    if (score >= 0.75) return existing;
  }
  return null;
}

export async function promoteMemory(input: { store: MemoryStore; memory: MemoryRecord; now: string }): Promise<MemoryRecord> {
  const decision = evaluatePromotion(input.memory);
  if (!decision.allowed) throw new Error(decision.reason);
  const conflict = await findGlobalConflict(input.store, input.memory);
  if (conflict) return input.store.write({ ...input.memory, status: "conflicted", updatedAt: input.now });
  return input.store.write({ ...input.memory, scope: "global", status: "active", projectId: undefined, workspaceId: undefined, updatedAt: input.now });
}

export async function purgeMemory(input: { store: MemoryStore; memory: MemoryRecord; actor: "paseo-client"; reason: string }): Promise<void> {
  const global = input.memory.scope === "global";
  const owner = memoryOwnerId(input.memory);
  const purged = await input.store.purgeDeep(input.memory.id, input.memory.scope, (record) =>
    global || (record.scope !== "global" && memoryOwnerId(record) === owner),
  );
  await input.store.auditPurge(purged ?? input.memory, input.reason);
}
