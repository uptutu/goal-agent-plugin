import { createHash } from "node:crypto";
import { z } from "zod";

import { goalOwnerId, RunMemoryTraceSchema, type EvidenceRecord, type GoalRecord, type RunMemoryTrace, type RunMemoryTraceEntry, type WorkflowRun } from "../../shared/model";
import { memoryOwnerId, MemoryScopeSchema, type MemoryRecord, type MemoryScope } from "../../shared/rsi-model";
import { DomainError } from "../errors";
import { stableStringify } from "../host-settings";
import { assessVerification } from "../verification/assessment";
import { StateStore } from "../state/store";
import { MEMORY_CONFIDENCE_FLOOR, type RetrievedMemory } from "./retrieval";
import type { MemoryStore } from "./store";

export const MEMORY_USAGE_COLLECTION = "memory-usage";
export const MAX_TRACE_ENTRIES = 50;

export const MemoryUsageOutcomeSchema = z.enum(["passed", "failed", "not_run"]);
export type MemoryUsageOutcome = z.infer<typeof MemoryUsageOutcomeSchema>;

export const MemoryUsageRecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  runId: z.string().min(1),
  goalId: z.string().min(1),
  workspaceId: z.string().min(1),
  memoryId: z.string().min(1),
  memoryScope: MemoryScopeSchema,
  memoryVersion: z.number().int().positive(),
  goalSpecHash: z.string().optional(),
  selectedAt: z.iso.datetime(),
  outcome: MemoryUsageOutcomeSchema.optional(),
  outcomeHeadSha: z.string().optional(),
  outcomeEvidenceIds: z.array(z.string()).optional(),
  evaluatedAt: z.iso.datetime().optional(),
  outcomeReason: z.string().optional(),
  attribution: z.literal("co-occurrence").default("co-occurrence"),
});
export type MemoryUsageRecord = z.infer<typeof MemoryUsageRecordSchema>;

export type MemoryUsageServiceOptions = {
  store: StateStore;
  memoryStore: MemoryStore;
  now?: () => string;
};

export type MemoryUsageStats = {
  memoryId: string;
  scope: MemoryScope;
  count: number;
  lastUsedAt?: string;
};

export type MemorySelectionOutcome = {
  trace: RunMemoryTrace;
  selected: RetrievedMemory[];
  recorded: { memoryId: string; scope: MemoryScope; version: number }[];
  skipped: { memoryId: string; scope?: MemoryScope; version?: number; reason: string }[];
};

export type PreparedMemorySelection = {
  selected: RetrievedMemory[];
  recordInjection: () => Promise<MemorySelectionOutcome>;
};

export type MemoryUsageEvaluation = {
  runId: string;
  outcome: MemoryUsageOutcome;
  reason: string;
  headSha?: string;
  evidenceIds: string[];
  evaluated: { memoryId: string; scope: MemoryScope; version: number; outcome: MemoryUsageOutcome; reason: string }[];
  invalidated: string[];
};

function usageRecordId(runId: string, scope: MemoryScope, memoryId: string, version: number): string {
  const key = `${runId}|${scope}|${memoryId}|${version}`;
  return `memory_usage_${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

function traceKey(entry: RunMemoryTraceEntry): string {
  return `${entry.scope}|${entry.memoryId}@${entry.version}`;
}

export class MemoryUsageService {
  private now: () => string;

  constructor(private options: MemoryUsageServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async recordSelection(input: {
    workspaceId: string;
    goal: GoalRecord;
    run: WorkflowRun;
    memories: RetrievedMemory[];
  }): Promise<MemorySelectionOutcome> {
    return (await this.prepareSelection(input)).recordInjection();
  }

  async prepareSelection(input: {
    workspaceId: string;
    goal: GoalRecord;
    run: WorkflowRun;
    memories: RetrievedMemory[];
  }): Promise<PreparedMemorySelection> {
    const { workspaceId, goal, run, memories } = input;
    const skipped: MemorySelectionOutcome["skipped"] = [];
    const candidates: { item: RetrievedMemory; entry: RunMemoryTraceEntry }[] = [];

    const refusal = this.ownershipRefusal(workspaceId, goal, run);
    if (refusal) {
      const { trace } = this.mergeTrace(run.memoryTrace, []);
      return {
        selected: [],
        recordInjection: async () => ({
          trace, selected: [], recorded: [],
          skipped: memories.map((item) => ({ memoryId: item.record.id, reason: refusal })),
        }),
      };
    }

    for (const item of memories) {
      const offered = item.record;
      const rejection = this.rejectionFor(offered, workspaceId);
      if (rejection) {
        skipped.push({ memoryId: offered.id, reason: rejection });
        continue;
      }
      const stored = await this.readStored(offered);
      if (!stored) {
        skipped.push({ memoryId: offered.id, reason: "the memory no longer exists" });
        continue;
      }
      if (stored.scope !== offered.scope || stored.version !== offered.version) {
        skipped.push({ memoryId: offered.id, reason: "the memory changed after it was selected" });
        continue;
      }
      if (!this.isCountable(stored, workspaceId)) {
        skipped.push({ memoryId: offered.id, reason: "the memory is not active and confident enough to count" });
        continue;
      }
      candidates.push({ item, entry: { memoryId: stored.id, scope: stored.scope, version: stored.version } });
    }

    const { accepted } = this.mergeTrace(run.memoryTrace, candidates.map((candidate) => candidate.entry));
    const injected = candidates.filter((candidate) => accepted.has(traceKey(candidate.entry)));
    for (const candidate of candidates.filter((item) => !accepted.has(traceKey(item.entry)))) {
      skipped.push({
        memoryId: candidate.entry.memoryId,
        scope: candidate.entry.scope,
        version: candidate.entry.version,
        reason: "the run trace is full",
      });
    }

    const selected = injected.map(candidate => candidate.item);
    return { selected, recordInjection: async () => {
      const recorded = await this.recordInjectionReferences({
        workspaceId, goal, run, entries: injected.map(candidate => candidate.entry), specHash: goal.specHash,
      });
      return { ...recorded, selected, skipped: [...skipped, ...recorded.skipped] };
    } };
  }

  async recordInjectionReferences(input: {
    workspaceId: string; goal: GoalRecord; run: WorkflowRun;
    entries: RunMemoryTraceEntry[]; specHash?: string; at?: string;
  }): Promise<MemorySelectionOutcome> {
    const { workspaceId, goal, run } = input;
    if (this.ownershipRefusal(workspaceId, goal, run)) throw new DomainError("NOT_FOUND", "The injection is not owned by this project");
    const entries = RunMemoryTraceSchema.parse({ schemaVersion: 1, entries: input.entries }).entries;
    if (entries.some(entry => entry.scope !== "project" && entry.scope !== "global")) {
      throw new DomainError("INVALID_INPUT", "Only project and global memory can be injected");
    }
    const selectedAt = z.iso.datetime().parse(input.at ?? this.now());
    const { trace, accepted } = this.mergeTrace(run.memoryTrace, entries);
    if (entries.some(entry => !accepted.has(traceKey(entry)))) throw new DomainError("STATE_CORRUPT", "The injection exceeds the run trace capacity");
    const recorded: MemorySelectionOutcome["recorded"] = [];
    const skipped: MemorySelectionOutcome["skipped"] = [];
    for (const entry of entries) {
      const { memoryId, scope, version } = entry;
      const id = usageRecordId(run.id, scope, memoryId, version);
      const created = await this.options.store.compareAndSwap<MemoryUsageRecord>(
        MEMORY_USAGE_COLLECTION, id, current => current === null,
        {
          schemaVersion: 1, id, runId: run.id, goalId: goal.id, workspaceId,
          memoryId, memoryScope: scope, memoryVersion: version,
          goalSpecHash: input.specHash, selectedAt, attribution: "co-occurrence",
        },
      );
      if (scope === "project") {
        const memory = await this.options.memoryStore.read(memoryId, scope);
        if (memory?.workspaceId === workspaceId && memory.version === version) await this.refreshUsageStats(memory, workspaceId);
      }
      if (created) recorded.push({ memoryId, scope, version });
      else skipped.push({ memoryId, scope, version, reason: "this run already counted this memory version" });
    }
    run.memoryTrace = trace;
    return { trace, selected: [], recorded, skipped };
  }

  async evaluateRun(input: { workspaceId: string; goal: GoalRecord; runId: string }): Promise<MemoryUsageEvaluation> {
    const { workspaceId, goal, runId } = input;
    if (goalOwnerId(goal) !== workspaceId) throw new DomainError("NOT_FOUND", "The goal is not owned by this workspace");
    const run = await this.options.store.read<WorkflowRun>("runs", runId);
    if (!run) throw new DomainError("NOT_FOUND", `Run not found: ${runId}`);
    if (run.goalId !== goal.id) throw new DomainError("INVALID_INPUT", "The run does not belong to the goal");
    if (run.ownerWorkspaceId !== workspaceId) throw new DomainError("NOT_FOUND", "The run is owned by another workspace");

    const usages = (await this.usageRecords()).filter((record) =>
      record.runId === runId && record.goalId === goal.id && record.workspaceId === workspaceId);
    const storedGoal = await this.options.store.read<GoalRecord>("goals", goal.id);
    const currentGoal = storedGoal ?? goal;
    if (goalOwnerId(currentGoal) !== workspaceId) throw new DomainError("NOT_FOUND", "The goal is not owned by this workspace");
    const assessment = assessVerification(currentGoal, run, await this.options.store.list<EvidenceRecord>("evidence"));
    const currentSpecHash = currentGoal.specHash;
    const evaluated: MemoryUsageEvaluation["evaluated"] = [];
    const invalidated: string[] = [];

    for (const usage of usages) {
      let outcome = assessment.outcome;
      let reason = assessment.reason;
      if (usage.goalSpecHash !== currentSpecHash) {
        outcome = "not_run";
        reason = "the goal specification changed after the memory was selected";
      }
      if (usage.outcomeHeadSha !== undefined && usage.outcomeHeadSha !== run.headSha) invalidated.push(usage.id);
      const saved = await this.options.store.compareAndSwap<MemoryUsageRecord>(
        MEMORY_USAGE_COLLECTION,
        usage.id,
        current => stableStringify(current) === stableStringify(usage),
        {
          ...usage,
          outcome,
          outcomeHeadSha: run.headSha,
          outcomeEvidenceIds: assessment.evidenceIds,
          evaluatedAt: this.now(),
          outcomeReason: reason,
        },
      );
      if (!saved) throw new DomainError("GOAL_CHANGED", "Memory usage changed during evaluation; retry");
      evaluated.push({ memoryId: usage.memoryId, scope: usage.memoryScope, version: usage.memoryVersion, outcome, reason });
    }

    const outcome = evaluated.some(item => item.outcome === "failed") ? "failed"
      : evaluated.some(item => item.outcome === "not_run") ? "not_run" : assessment.outcome;
    return {
      runId,
      outcome,
      reason: outcome === assessment.outcome ? assessment.reason : "a memory outcome is invalid for the current specification",
      headSha: run.headSha,
      evidenceIds: assessment.evidenceIds,
      evaluated,
      invalidated,
    };
  }

  async usageForRun(runId: string): Promise<MemoryUsageRecord[]> {
    return (await this.usageRecords())
      .filter((record) => record.runId === runId)
      .sort((left, right) => left.selectedAt.localeCompare(right.selectedAt));
  }

  async usageStats(memoryId: string, scope: MemoryScope = "project"): Promise<MemoryUsageStats> {
    const ofMemory = (await this.usageRecords()).filter((record) => record.memoryId === memoryId && record.memoryScope === scope);
    const lastUsedAt = ofMemory.map((record) => record.selectedAt).sort().at(-1);
    return {
      memoryId,
      scope,
      count: ofMemory.length,
      ...(lastUsedAt ? { lastUsedAt } : {}),
    };
  }

  private async usageRecords(): Promise<MemoryUsageRecord[]> {
    const records: MemoryUsageRecord[] = [];
    for (const record of await this.options.store.list<MemoryUsageRecord>(MEMORY_USAGE_COLLECTION)) {
      const parsed = MemoryUsageRecordSchema.safeParse(record);
      if (parsed.success) records.push(parsed.data);
    }
    return records;
  }

  private async refreshUsageStats(record: MemoryRecord, workspaceId: string): Promise<boolean> {
    if (record.scope !== "project") return false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const live = await this.options.store.read<MemoryRecord>("memories", record.id);
      if (!live || live.scope !== "project" || !this.isCountable(live, workspaceId) || live.version !== record.version) return false;
      const stats = await this.usageStats(record.id, "project");
      if (live.usageCount === stats.count && live.lastUsedAt === stats.lastUsedAt) return true;
      const updated = await this.options.store.compareAndSwap<MemoryRecord>(
        "memories",
        record.id,
        (current) => !!current && this.sameSnapshot(current, live) && this.isCountable(current, workspaceId) && current.version === record.version,
        { ...live, usageCount: stats.count, lastUsedAt: stats.lastUsedAt },
      );
      if (updated) return true;
    }
    return false;
  }

  private sameSnapshot(left: MemoryRecord, right: MemoryRecord): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  private isCountable(record: MemoryRecord, workspaceId: string): boolean {
    if (record.status !== "active") return false;
    if (record.confidence < MEMORY_CONFIDENCE_FLOOR) return false;
    if (record.scope === "global") return true;
    return memoryOwnerId(record) === workspaceId;
  }

  private rejectionFor(record: MemoryRecord, workspaceId: string): string | null {
    if (record.scope !== "global" && memoryOwnerId(record) !== workspaceId) {
      return "the memory belongs to another scope";
    }
    if (record.status !== "active") return "the memory is not active";
    if (record.confidence < MEMORY_CONFIDENCE_FLOOR) return "the memory is not confident enough to count";
    return null;
  }

  private async readStored(offered: MemoryRecord): Promise<MemoryRecord | null> {
    const found = await this.options.memoryStore.read(offered.id, offered.scope);
    return found && found.scope === offered.scope ? found : null;
  }

  private mergeTrace(existing: RunMemoryTrace | undefined, entries: RunMemoryTraceEntry[]): { trace: RunMemoryTrace; accepted: Set<string> } {
    const merged = [...(existing?.entries ?? [])];
    const seen = new Set(merged.map(traceKey));
    const accepted = new Set<string>();
    for (const entry of entries) {
      const key = traceKey(entry);
      if (seen.has(key)) {
        accepted.add(key);
        continue;
      }
      if (merged.length >= MAX_TRACE_ENTRIES) continue;
      seen.add(key);
      merged.push(entry);
      accepted.add(key);
    }
    return { trace: RunMemoryTraceSchema.parse({ schemaVersion: 1, entries: merged }), accepted };
  }

  private ownershipRefusal(workspaceId: string, goal: GoalRecord, run: WorkflowRun): string | null {
    if (goalOwnerId(goal) !== workspaceId) return "the goal is not owned by this workspace";
    if (run.goalId !== goal.id) return "the run does not belong to the goal";
    if (run.ownerWorkspaceId !== workspaceId) return "the run is not owned by this workspace";
    return null;
  }
}
