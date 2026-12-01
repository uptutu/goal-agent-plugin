import { randomUUID } from "node:crypto";
import type { ProjectConfig } from "../../shared/model";
import { GoalRecordSchema } from "../../shared/model";
import { MaintenanceRunSchema, PolicySuggestionSchema, SkillProposalSchema, type MaintenanceRun, type MemoryRecord, type SkillProposal } from "../../shared/rsi-model";
import { StateStore } from "../state/store";
import type { MemoryStore } from "./store";
import { evaluatePromotion, findGlobalConflict, promoteMemory } from "./promotion";

export type MaintenanceRunnerOptions = { store: StateStore; memoryStore: MemoryStore; now?: () => string; id?: () => string };

export function createSkillProposal(input: { store: StateStore; memory: MemoryRecord; project: ProjectConfig }): SkillProposal {
  const existing = input.memory.sourceMemoryIds.length ? input.memory.sourceMemoryIds[0] : input.memory.id;
  return SkillProposalSchema.parse({
    schemaVersion: 1, id: `skill_${randomUUID()}`, projectId: input.project.id, sourceMemoryIds: [existing],
    title: `Skill: ${input.memory.rule}`, rationale: input.memory.reason,
    content: `# ${input.memory.rule}\n\n${input.memory.reason}\n\nEvidence: ${input.memory.evidenceRefs.join(", ")}\n\nUse when the task matches: ${input.memory.tags.join(", ")}`,
    status: "awaiting-approval", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
}

export class MaintenanceRunner {
  private now: () => string;
  private id: () => string;
  constructor(private options: MaintenanceRunnerOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.id = options.id ?? (() => randomUUID());
  }

  async runWeekly(project: ProjectConfig, dateKey: string): Promise<MaintenanceRun> {
    const id = `maintenance_${project.id}_weekly_${dateKey}`;
    const existing = await this.options.store.read<MaintenanceRun>("maintenance-runs", id);
    if (existing) return existing;
    const memories = await this.options.memoryStore.listProject(project.id);
    const cleanupCandidates = memories.filter((memory) => memory.confidence < 0.4 || (memory.usageCount === 0 && Date.parse(this.now()) - Date.parse(memory.updatedAt) > 30 * 86_400_000)).map((memory) => memory.id);
    const seenRules = new Set<string>();
    for (const memory of memories) {
      const rule = memory.rule.replace(/\s+/g, " ").trim().toLowerCase();
      if (seenRules.has(rule)) cleanupCandidates.push(memory.id);
      seenRules.add(rule);
      if (await findGlobalConflict(this.options.memoryStore, memory)) cleanupCandidates.push(memory.id);
    }
    const run = MaintenanceRunSchema.parse({
      schemaVersion: 1, id, projectId: project.id, kind: "weekly", dateKey, status: "complete",
      cleanupCandidates: [...new Set(cleanupCandidates)], purgedMemoryIds: [], skillProposalIds: [], policySuggestionIds: [],
      summary: `Reviewed ${memories.length} project memories; ${new Set(cleanupCandidates).size} cleanup/conflict candidates; no permanent deletion performed`, createdAt: this.now(),
    });
    await this.options.store.write("maintenance-runs", id, run);
    return run;
  }

  async runMonthly(project: ProjectConfig, dateKey: string): Promise<MaintenanceRun> {
    const id = `maintenance_${project.id}_monthly_${dateKey}`;
    const existing = await this.options.store.read<MaintenanceRun>("maintenance-runs", id);
    if (existing) return existing;
    const memories = await this.options.memoryStore.listProject(project.id);
    const proposals = await this.options.store.list<SkillProposal>("skill-proposals");
    const skillProposalIds: string[] = [];
    const ruleUpgradeGoalIds: string[] = [];
    const policySuggestionIds: string[] = [];
    const allProjectMemories = await this.options.memoryStore.listAllProject();
    const grouped = new Map<string, MemoryRecord>();
    for (const memory of allProjectMemories) {
      const key = memory.rule.replace(/\s+/g, " ").trim().toLowerCase();
      const existing = grouped.get(key);
      grouped.set(key, existing ? {
        ...existing, projects: [...new Set([...existing.projects, ...memory.projects])], seenDates: [...new Set([...existing.seenDates, ...memory.seenDates])].sort(),
        evidenceRefs: [...new Set([...existing.evidenceRefs, ...memory.evidenceRefs])], fixRefs: [...new Set([...existing.fixRefs, ...memory.fixRefs])],
        confidence: Math.max(existing.confidence, memory.confidence), updatedAt: this.now(),
      } : memory);
    }
    for (const memory of grouped.values()) {
      const candidate = memory.scope === "global-candidate" ? memory : { ...memory, scope: "global-candidate" as const };
      const decision = evaluatePromotion(candidate);
      if (decision.allowed && this.options.memoryStore.hasGlobalStore()) await promoteMemory({ store: this.options.memoryStore, memory: candidate, now: this.now() });
    }
    for (const memory of await this.options.memoryStore.listGlobal()) {
      if (new Set(memory.seenDates).size < 3 || !memory.fixRefs.length) continue;
      const goalId = `rule_upgrade_${memory.id}`;
      if (await this.options.store.read("goals", goalId)) continue;
      const goal = GoalRecordSchema.parse({
        schemaVersion: 1, id: goalId, projectId: project.id, parentGoalId: project.id, kind: "maintenance", status: "awaiting-confirmation",
        rawInput: `Propose a reviewed rule update for: ${memory.rule}`, specRevision: 0, acceptance: [],
        boundaries: { allowPaths: ["docs/", "LESSONS.md"], forbidPaths: [] }, riskLevel: "low", createdBy: "goal-agent", createdAt: this.now(),
      });
      await this.options.store.write("goals", goalId, goal);
      ruleUpgradeGoalIds.push(goalId);
    }
    const lowConfidence = memories.filter((item) => item.confidence < 0.6);
    if (lowConfidence.length) {
      const suggestion = PolicySuggestionSchema.parse({
        schemaVersion: 1, id: `policy_${randomUUID()}`, projectId: project.id,
        metricEvidence: lowConfidence.map((item) => `memory:${item.id}:confidence=${item.confidence}`),
        proposedChange: { minimumMemoryConfidenceForInjection: 0.6 }, expectedImpact: "Reduce irrelevant or low-confidence memory injection",
        risk: "low", status: "proposed", createdAt: this.now(), updatedAt: this.now(),
      });
      await this.options.store.write("policy-suggestions", suggestion.id, suggestion);
      policySuggestionIds.push(suggestion.id);
    }
    for (const memory of memories.filter((item) => item.status === "active" && item.confidence >= 0.8 && new Set(item.seenDates).size >= 3 && item.evidenceRefs.length > 0 && item.tags.some((tag) => ["procedure", "verification", "testing", "debug"].includes(tag)))) {
      if (proposals.some((proposal) => proposal.sourceMemoryIds.includes(memory.id))) continue;
      const proposal = createSkillProposal({ store: this.options.store, memory, project });
      await this.options.store.write("skill-proposals", proposal.id, proposal);
      skillProposalIds.push(proposal.id);
    }
    const run = MaintenanceRunSchema.parse({
      schemaVersion: 1, id, projectId: project.id, kind: "monthly", dateKey, status: "complete",
      cleanupCandidates: [], purgedMemoryIds: [], skillProposalIds, ruleUpgradeGoalIds, policySuggestionIds,
      summary: `Distilled ${skillProposalIds.length} skill proposals, ${ruleUpgradeGoalIds.length} rule-upgrade goals, ${policySuggestionIds.length} policy suggestions, and reviewed ${memories.length} memories for global quality`, createdAt: this.now(),
    });
    await this.options.store.write("maintenance-runs", id, run);
    return run;
  }
}
