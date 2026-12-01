import { randomUUID } from "node:crypto";
import type { GoalRecord, ProjectConfig } from "../../shared/model";
import type { EvidenceRecord } from "../../shared/model";
import type { MemoryRecord } from "../../shared/rsi-model";
import { localDateKey } from "../learning/nightly";
import { StateStore } from "../state/store";
import type { MemoryStore } from "./store";

export class MemoryIngestionService {
  constructor(private options: { store: StateStore; memoryStore: MemoryStore; now?: () => string }) {}
  private now = this.options.now ?? (() => new Date().toISOString());

  async captureCorrection(input: { project: ProjectConfig; text: string; goalId?: string }): Promise<MemoryRecord> {
    const rule = `User correction: ${input.text.trim()}`;
    const existing = (await this.options.memoryStore.listProject(input.project.id)).find((item) => item.rule.toLowerCase() === rule.toLowerCase());
    const date = localDateKey(this.now(), input.project.timezone);
    const refs = [input.goalId ? `goal:${input.goalId}` : "user-correction"];
    const memory: MemoryRecord = existing ? {
      ...existing, seenDates: [...new Set([...existing.seenDates, date])].sort(), evidenceRefs: [...new Set([...existing.evidenceRefs, ...refs])], updatedAt: this.now(),
    } : {
      schemaVersion: 1, id: `memory_${randomUUID()}`, scope: "project", projectId: input.project.id, rule,
      reason: "Explicit user correction", evidenceRefs: refs, fixRefs: [], seenDates: [date], projects: [input.project.id],
      confidence: 0.8, status: "candidate", version: 1, tags: ["correction", "procedure"], sourceMemoryIds: [], usageCount: 0,
      createdAt: this.now(), updatedAt: this.now(),
    };
    return this.options.memoryStore.write(memory);
  }

  async captureRun(input: { project: ProjectConfig; goal: GoalRecord; runId: string }): Promise<MemoryRecord | null> {
    const evidence = (await this.options.store.list<EvidenceRecord>("evidence")).filter((item) => item.runId === input.runId);
    const failed = evidence.find((item) => item.required && item.status !== "passed");
    const review = evidence.find((item) => item.kind === "review" && item.status === "passed");
    if (!failed && !review) return null;
    const rule = failed
      ? `Before repeating similar work, verify: ${failed.label}`
      : `Repeat the verified delivery pattern for: ${input.goal.spec?.title ?? input.goal.id}`;
    const reason = failed ? failed.reason ?? failed.summary : "Independent review and required evidence passed for the delivered HEAD";
    const refs = [failed ?? review!].map((item) => `evidence:${item.id}`).concat(`run:${input.runId}`, `goal:${input.goal.id}`);
    const existing = (await this.options.memoryStore.listProject(input.project.id)).find((item) => item.rule.toLowerCase() === rule.toLowerCase());
    const date = localDateKey(this.now(), input.project.timezone);
    const memory: MemoryRecord = existing ? {
      ...existing, seenDates: [...new Set([...existing.seenDates, date])].sort(), projects: [...new Set([...existing.projects, input.project.id])],
      evidenceRefs: [...new Set([...existing.evidenceRefs, ...refs])], confidence: Math.min(1, existing.confidence + 0.05), updatedAt: this.now(),
    } : {
      schemaVersion: 1, id: `memory_${randomUUID()}`, scope: "project", projectId: input.project.id, rule, reason,
      evidenceRefs: refs, fixRefs: failed ? [] : [`goal:${input.goal.id}`], seenDates: [date], projects: [input.project.id], confidence: failed ? 0.55 : 0.7,
      status: "candidate", version: 1, tags: failed ? ["debug", "verification"] : ["verification", "procedure"],
      sourceMemoryIds: [], usageCount: 0, createdAt: this.now(), updatedAt: this.now(),
    };
    return this.options.memoryStore.write(memory);
  }
}
