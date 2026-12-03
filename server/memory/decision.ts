import { randomUUID } from "node:crypto";

import { MemoryRecordSchema, memoryOwnerId, type MemoryRecord, type MemoryScope } from "../../shared/rsi-model";
import { DomainError } from "../errors";
import type { StateStore } from "../state/store";

export const MEMORY_ACTIVATION_MIN_CONFIDENCE = 0.6;

export type MemoryDecision = "activate" | "deprecate";

export type MemoryDecisionInput = {
  store: StateStore;
  workspaceId: string;
  memoryId: string;
  expectedVersion: number;
  decision: MemoryDecision;
  reason: string;
  assertCanActivate?: (workspaceId: string) => Promise<void>;
  now?: () => string;
};

export type MemoryDecisionResult = {
  memoryId: string;
  scope: MemoryScope;
  decision: MemoryDecision;
  status: "active" | "deprecated";
  fromVersion: number;
  toVersion: number;
  updatedAt: string;
};

type ProjectMemory = { snapshot: string; record: MemoryRecord };

async function readProjectMemory(input: MemoryDecisionInput): Promise<ProjectMemory> {
  const raw = await input.store.read<MemoryRecord>("memories", input.memoryId);
  if (!raw) throw new DomainError("NOT_FOUND", `Memory not found: ${input.memoryId}`);
  const parsed = MemoryRecordSchema.safeParse(raw);
  if (!parsed.success) throw new DomainError("STATE_CORRUPT", `Corrupt memory record: ${input.memoryId}`);
  if (parsed.data.scope !== "project") throw new DomainError("NOT_FOUND", `Memory not found: ${input.memoryId}`);
  return { snapshot: JSON.stringify(raw), record: parsed.data };
}

function activationBlockers(record: MemoryRecord): string[] {
  const blockers: string[] = [];
  if (record.status !== "candidate") blockers.push(`memory is ${record.status}, not a candidate`);
  if (!record.evidenceRefs.length) blockers.push("no evidence references");
  if (record.confidence < MEMORY_ACTIVATION_MIN_CONFIDENCE) {
    blockers.push(`confidence ${record.confidence} is below ${MEMORY_ACTIVATION_MIN_CONFIDENCE}`);
  }
  return blockers;
}

async function requireActivatableProject(input: MemoryDecisionInput): Promise<void> {
  if (!input.assertCanActivate) {
    throw new DomainError("PERMISSION_REQUIRED", "Activation requires an active and available Project");
  }
  await input.assertCanActivate(input.workspaceId);
}

export async function decideMemory(input: MemoryDecisionInput): Promise<MemoryDecisionResult> {
  if (!input.reason?.trim()) throw new DomainError("INVALID_INPUT", "A decision reason is required");
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new DomainError("INVALID_INPUT", "expectedVersion must be a positive integer");
  }

  const { snapshot, record } = await readProjectMemory(input);

  if (memoryOwnerId(record) !== input.workspaceId) {
    throw new DomainError("NOT_FOUND", `Memory not found: ${input.memoryId}`);
  }

  if (record.version !== input.expectedVersion) {
    throw new DomainError("GOAL_CHANGED", `Memory changed since it was read (version ${record.version}); reload before retrying`);
  }

  if (record.status === "conflicted") {
    throw new DomainError("INVALID_TRANSITION", "Conflicted memory requires review before it can change");
  }

  if (input.decision === "deprecate") {
    if (record.status !== "active") {
      throw new DomainError("INVALID_TRANSITION", `Only active memory can be deprecated: ${input.memoryId} is ${record.status}`);
    }
  } else {
    const blockers = activationBlockers(record);
    if (blockers.length) {
      throw new DomainError("INVALID_INPUT", `Activation requires a reviewed candidate: ${blockers.join("; ")}`);
    }
    await requireActivatableProject(input);
  }

  const now = (input.now ?? (() => new Date().toISOString()))();
  const nextStatus = input.decision === "activate" ? "active" as const : "deprecated" as const;
  const next: MemoryRecord = { ...record, status: nextStatus, version: record.version + 1, updatedAt: now };
  const saved = await input.store.compareAndSwap<MemoryRecord>("memories", record.id, (current) =>
    current !== null && JSON.stringify(current) === snapshot,
  next);
  if (!saved) {
    throw new DomainError("GOAL_CHANGED", "Memory changed before the decision was saved; reload and retry");
  }

  await input.store.appendEvent({
    schemaVersion: 1, id: randomUUID(), at: now, actor: "paseo-client",
    action: "knowledge.memory.decision", result: input.decision,
    details: {
      workspaceId: input.workspaceId,
      memoryId: record.id,
      memoryScope: record.scope,
      decision: input.decision,
      fromVersion: record.version,
      toVersion: next.version,
    },
  });

  return {
    memoryId: record.id,
    scope: record.scope,
    decision: input.decision,
    status: nextStatus,
    fromVersion: record.version,
    toVersion: next.version,
    updatedAt: now,
  };
}
