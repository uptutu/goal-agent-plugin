import { randomUUID } from "node:crypto";
import type { ProjectConfig } from "../shared/model";
import type { GoalService } from "./goals/service";
import { StateStore } from "./state/store";

export type RsiCandidate = { title: string; rawInput: string; evidence: string[] };
export type RsiState = { projectId: string; lastMergedAt?: string; nextScanAt?: string; lastStatus?: string; failures: number };

export type RsiScanOutcome = RsiCandidate[] | { handled: true; status: "scheduled" | "no-action" };
export class RsiController {
  constructor(private options: { store: StateStore; goals: GoalService; scanner: (project: ProjectConfig, since?: string) => Promise<RsiScanOutcome>; now?: () => string; onGoalCreated?: (goal: Awaited<ReturnType<GoalService["create"]>>) => Promise<void> }) {}
  private now = this.options.now ?? (() => new Date().toISOString());

  async onMerged(projectId: string, mergedAt: string, cooldownMinutes = 60): Promise<void> {
    const state = await this.state(projectId);
    await this.options.store.write("rsi", projectId, { ...state, lastMergedAt: mergedAt, nextScanAt: new Date(Date.parse(mergedAt) + cooldownMinutes * 60_000).toISOString(), lastStatus: "merged", failures: 0 });
  }

  private async state(projectId: string): Promise<RsiState> {
    return (await this.options.store.read<RsiState>("rsi", projectId)) ?? { projectId, failures: 0 };
  }

  async scanIfDue(project: ProjectConfig, now: string): Promise<{ status: "scheduled"; goalId: string } | { status: "no-action" | "cooling-down" | "backoff"; nextScanAt: string }> {
    const state = await this.state(project.id);
    if (state.nextScanAt && Date.parse(now) < Date.parse(state.nextScanAt)) return { status: state.lastStatus === "merged" ? "cooling-down" : "backoff", nextScanAt: state.nextScanAt };
    try {
      const scanned = await this.options.scanner(project, state.lastMergedAt);
      if (!Array.isArray(scanned)) {
        const nextScanAt = new Date(Date.parse(now) + project.rsiCooldownMinutes * 60_000).toISOString();
        await this.options.store.write("rsi", project.id, { ...state, nextScanAt, lastStatus: scanned.status, failures: 0 });
        return scanned.status === "scheduled" ? { status: "scheduled", goalId: "" } : { status: "no-action", nextScanAt };
      }
      const candidates = scanned;
      if (!candidates.length) {
        const nextScanAt = new Date(Date.parse(now) + project.rsiCooldownMinutes * 60_000).toISOString();
        await this.options.store.write("rsi", project.id, { ...state, nextScanAt, lastStatus: "no-action", failures: 0 });
        return { status: "no-action", nextScanAt };
      }
      if (project.automationMode === "observe") {
        const nextScanAt = new Date(Date.parse(now) + project.rsiCooldownMinutes * 60_000).toISOString();
        await this.options.store.write("rsi", project.id, { ...state, nextScanAt, lastStatus: "no-action" });
        return { status: "no-action", nextScanAt };
      }
      const candidate = candidates[0];
      const goal = await this.options.goals.create({ projectId: project.id, rawInput: candidate.rawInput, source: { kind: "manual" } });
      await this.options.store.write("goals", goal.id, { ...goal, kind: "rsi", parentGoalId: project.id });
      await this.options.onGoalCreated?.({ ...goal, kind: "rsi", parentGoalId: project.id });
      await this.options.store.write("rsi", project.id, { ...state, nextScanAt: new Date(Date.parse(now) + project.rsiCooldownMinutes * 60_000).toISOString(), lastStatus: "scheduled", failures: 0 });
      return { status: "scheduled", goalId: goal.id };
    } catch {
      const failures = state.failures + 1;
      const delay = Math.min(3_600_000 * 2 ** (failures - 1), 21_600_000);
      const nextScanAt = new Date(Date.parse(now) + delay).toISOString();
      await this.options.store.write("rsi", project.id, { ...state, failures, nextScanAt, lastStatus: "backoff" });
      return { status: "backoff", nextScanAt };
    }
  }
}
