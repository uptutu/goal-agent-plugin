import { createHash } from "node:crypto";
import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import { MemoryRecordSchema, type MemoryRecord } from "../../shared/rsi-model";
import type { ProjectConfig } from "../../shared/project";
import { localDateKey } from "../learning/nightly";
import { hasRequiredEvidence } from "../security/policy";
import { StateStore } from "../state/store";
import type { MemoryStore } from "./store";
import { DomainError } from "../errors";
import { requireWorkspaceRecord } from "../workspaces/ownership";

export class MemoryIngestionService {
  constructor(private options: { store: StateStore; memoryStore: MemoryStore; now?: () => string }) {}
  private now = this.options.now ?? (() => new Date().toISOString());

  private async upsert(workspaceId: string, rule: string, build: (existing: MemoryRecord | null, id: string) => MemoryRecord): Promise<MemoryRecord> {
    const normalized = rule.toLowerCase();
    const newId = `memory_${createHash("sha256").update(JSON.stringify([workspaceId, normalized])).digest("hex").slice(0, 32)}`;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const found = (await this.options.memoryStore.listProject(workspaceId))
        .find(item => item.scope === "project" && item.rule.toLowerCase() === normalized);
      const id = found?.id ?? newId;
      const raw = await this.options.store.read<MemoryRecord>("memories", id);
      const existing = raw ? MemoryRecordSchema.parse(raw) : null;
      if (existing && (existing.workspaceId !== workspaceId || existing.scope !== "project" || existing.rule.toLowerCase() !== normalized)) {
        throw new DomainError("GOAL_CHANGED", "Memory ownership or content changed during capture");
      }
      const next = build(existing, id);
      const snapshot = JSON.stringify(raw);
      const saved = await this.options.store.compareAndSwap<MemoryRecord>(
        "memories", id, current => JSON.stringify(current) === snapshot, next,
      );
      if (saved) return next;
    }
    throw new DomainError("GOAL_CHANGED", "Memory changed repeatedly during capture; retry");
  }

  async captureCorrection(input: { workspace: ProjectConfig; text: string; goalId?: string }): Promise<MemoryRecord> {
    if (!input.text.trim()) throw new DomainError("INVALID_INPUT", "A correction is required");
    if (input.goalId) await requireWorkspaceRecord<GoalRecord>(this.options.store, "goals", input.goalId, input.workspace.scope);
    const rule = `User correction: ${input.text.trim()}`;
    const date = localDateKey(this.now(), input.workspace.timezone);
    const refs = [input.goalId ? `goal:${input.goalId}` : "user-correction"];
    return this.upsert(input.workspace.scope, rule, (existing, id) => existing ? {
      ...existing, seenDates: [...new Set([...existing.seenDates, date])].sort(), evidenceRefs: [...new Set([...existing.evidenceRefs, ...refs])], updatedAt: this.now(),
    } : {
      schemaVersion: 1, id, scope: "project", workspaceId: input.workspace.scope, rule,
      reason: "Explicit user correction", evidenceRefs: refs, fixRefs: [], seenDates: [date], projects: [input.workspace.scope],
      confidence: 0.8, status: "candidate", version: 1, tags: ["correction", "procedure"], sourceMemoryIds: [], usageCount: 0,
      createdAt: this.now(), updatedAt: this.now(),
    });
  }

  async captureRun(input: { workspace: ProjectConfig; goal: GoalRecord; runId: string }): Promise<MemoryRecord | null> {
    const { goal, runId, workspace } = input;
    if (goal.workspaceId !== workspace.scope || !["merged", "failed", "blocked"].includes(goal.status)) return null;
    const run = await this.options.store.read<WorkflowRun>("runs", runId);
    if (run?.goalId !== goal.id || (run.ownerWorkspaceId && run.ownerWorkspaceId !== workspace.scope)) return null;
    const activeEvidence = run.verificationEvidenceIds ? new Set(run.verificationEvidenceIds) : undefined;
    const evidence = (await this.options.store.list<EvidenceRecord>("evidence")).filter(item =>
      item.runId === runId && item.goalId === goal.id && item.observedSha === run.headSha && (!activeEvidence || activeEvidence.has(item.id)));
    const failed = evidence.find((item) => item.required && item.status !== "passed");
    const review = evidence.find((item) => item.kind === "review" && item.status === "passed");
    if (goal.status === "merged") {
      if (failed || !review || !goal.mergedSha || !run.headSha || !hasRequiredEvidence(goal, evidence, run.headSha)) return null;
    } else if (!failed) {
      return null;
    }
    const rule = failed
      ? `Before repeating similar work, verify: ${failed.label}`
      : `Repeat the verified delivery pattern for: ${input.goal.spec?.title ?? input.goal.id}`;
    const reason = failed ? failed.reason ?? failed.summary : "Independent review and required evidence passed for the delivered HEAD";
    const runRef = `run:${runId}`;
    const refs = [`evidence:${(failed ?? review!).id}`, runRef, `goal:${goal.id}`];
    const date = localDateKey(this.now(), input.workspace.timezone);
    return this.upsert(input.workspace.scope, rule, (existing, id) => existing?.evidenceRefs.includes(runRef) ? existing : existing ? {
      ...existing, seenDates: [...new Set([...existing.seenDates, date])].sort(), projects: [...new Set([...existing.projects, input.workspace.scope])],
      evidenceRefs: [...new Set([...existing.evidenceRefs, ...refs])], confidence: Math.min(1, existing.confidence + 0.05), updatedAt: this.now(),
    } : {
      schemaVersion: 1, id, scope: "project", workspaceId: input.workspace.scope, rule, reason,
      evidenceRefs: refs, fixRefs: failed ? [] : [`goal:${input.goal.id}`], seenDates: [date], projects: [input.workspace.scope], confidence: failed ? 0.55 : 0.7,
      status: "candidate", version: 1, tags: failed ? ["debug", "verification"] : ["verification", "procedure"],
      sourceMemoryIds: [], usageCount: 0, createdAt: this.now(), updatedAt: this.now(),
    });
  }
}
