import { randomUUID } from "node:crypto";
import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { MemoryRecord } from "../../shared/rsi-model";
import type { ProjectConfig } from "../../shared/project";
import { localDateKey } from "../learning/nightly";
import { hasRequiredEvidence } from "../security/policy";
import { StateStore } from "../state/store";
import type { MemoryStore } from "./store";

export class MemoryIngestionService {
  constructor(private options: { store: StateStore; memoryStore: MemoryStore; now?: () => string }) {}
  private now = this.options.now ?? (() => new Date().toISOString());

  async captureCorrection(input: { workspace: ProjectConfig; text: string; goalId?: string }): Promise<MemoryRecord> {
    const rule = `User correction: ${input.text.trim()}`;
    const existing = (await this.options.memoryStore.listProject(input.workspace.scope)).find((item) => item.rule.toLowerCase() === rule.toLowerCase());
    const date = localDateKey(this.now(), input.workspace.timezone);
    const refs = [input.goalId ? `goal:${input.goalId}` : "user-correction"];
    const memory: MemoryRecord = existing ? {
      ...existing, seenDates: [...new Set([...existing.seenDates, date])].sort(), evidenceRefs: [...new Set([...existing.evidenceRefs, ...refs])], updatedAt: this.now(),
    } : {
      schemaVersion: 1, id: `memory_${randomUUID()}`, scope: "project", workspaceId: input.workspace.scope, rule,
      reason: "Explicit user correction", evidenceRefs: refs, fixRefs: [], seenDates: [date], projects: [input.workspace.scope],
      confidence: 0.8, status: "candidate", version: 1, tags: ["correction", "procedure"], sourceMemoryIds: [], usageCount: 0,
      createdAt: this.now(), updatedAt: this.now(),
    };
    return this.options.memoryStore.write(memory);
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
    const existing = (await this.options.memoryStore.listProject(input.workspace.scope)).find((item) => item.rule.toLowerCase() === rule.toLowerCase());
    if (existing?.evidenceRefs.includes(runRef)) return existing;
    const date = localDateKey(this.now(), input.workspace.timezone);
    const memory: MemoryRecord = existing ? {
      ...existing, seenDates: [...new Set([...existing.seenDates, date])].sort(), projects: [...new Set([...existing.projects, input.workspace.scope])],
      evidenceRefs: [...new Set([...existing.evidenceRefs, ...refs])], confidence: Math.min(1, existing.confidence + 0.05), updatedAt: this.now(),
    } : {
      schemaVersion: 1, id: `memory_${randomUUID()}`, scope: "project", workspaceId: input.workspace.scope, rule, reason,
      evidenceRefs: refs, fixRefs: failed ? [] : [`goal:${input.goal.id}`], seenDates: [date], projects: [input.workspace.scope], confidence: failed ? 0.55 : 0.7,
      status: "candidate", version: 1, tags: failed ? ["debug", "verification"] : ["verification", "procedure"],
      sourceMemoryIds: [], usageCount: 0, createdAt: this.now(), updatedAt: this.now(),
    };
    return this.options.memoryStore.write(memory);
  }
}
