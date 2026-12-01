import { randomUUID } from "node:crypto";
import type { LessonRecord, ProjectConfig, StoredEvent } from "../../shared/model";
import { StateStore } from "../state/store";

export type LessonCandidate = { rule: string; reason: string; evidenceRefs: string[]; fixRefs?: string[] };
export type NightlyReport = { id: string; projectId: string; dateKey: string; summary: string; dream: string; lessons: LessonRecord[]; doneRight: string[]; promotionGoalIds: string[] };

export function localDateKey(instant: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instant));
}

export function mergeLesson(existing: LessonRecord | null, candidate: LessonCandidate, date: string): LessonRecord {
  const lesson = existing ?? { schemaVersion: 1, id: `lesson_${randomUUID()}`, projectId: "legacy", rule: candidate.rule.trim(), reason: candidate.reason, evidenceRefs: [], fixRefs: [], doneRight: [], seenDates: [], status: "candidate" as const };
  return { ...lesson, seenDates: [...new Set([...lesson.seenDates, date])].sort(), evidenceRefs: [...new Set([...lesson.evidenceRefs, ...candidate.evidenceRefs])], fixRefs: [...new Set([...lesson.fixRefs, ...(candidate.fixRefs ?? [])])] };
}

export function shouldPromote(lesson: LessonRecord): boolean {
  return new Set(lesson.seenDates).size >= 3;
}

export type NightlyGenerator = (input: { project: ProjectConfig; dateKey: string; events: StoredEvent[] }) => Promise<{ summary: string; dream: string; candidates: LessonCandidate[]; doneRight: string[] }>;

export class NightlyRunner {
  private inFlight = new Map<string, Promise<NightlyReport>>();
  constructor(private store: StateStore, private generate: NightlyGenerator) {}

  async run(project: ProjectConfig, date: string): Promise<NightlyReport> {
    const id = `${project.id}-${date}`;
    const active = this.inFlight.get(id);
    if (active) return active;
    const work = this.runOnce(project, date, id);
    this.inFlight.set(id, work);
    try { return await work; } finally { this.inFlight.delete(id); }
  }

  private async runOnce(project: ProjectConfig, date: string, id: string): Promise<NightlyReport> {
    const existing = await this.store.read<NightlyReport>("nightly", id);
    if (existing) return existing;
    await this.store.write("nightly-locks", id, { id, status: "running", startedAt: new Date().toISOString() });
    const events = (await this.store.list<StoredEvent>("events")).filter((event) => localDateKey(event.at, project.timezone) === date);
    const generated = await this.generate({ project, dateKey: date, events });
    const lessons = [...await this.store.list<LessonRecord>("lessons")];
    for (const candidate of generated.candidates) {
      const index = lessons.findIndex((lesson) => lesson.rule.replace(/\s+/g, " ").trim().toLowerCase() === candidate.rule.replace(/\s+/g, " ").trim().toLowerCase());
      const merged = mergeLesson(index >= 0 ? lessons[index] : null, candidate, date);
      merged.projectId = project.id;
      if (index >= 0) lessons[index] = merged; else lessons.push(merged);
      await this.store.write("lessons", merged.id, merged);
    }
    const promotionGoalIds: string[] = [];
    for (const lesson of lessons.filter((item) => item.projectId === project.id && shouldPromote(item) && item.status === "candidate")) {
      const goalId = `lesson_promotion_${lesson.id}`;
      if (!(await this.store.read("goals", goalId))) {
        await this.store.write("goals", goalId, { schemaVersion: 1, id: goalId, projectId: project.id, parentGoalId: project.id, kind: "maintenance", status: "awaiting-confirmation", rawInput: `Propose a rule update for: ${lesson.rule}`, specRevision: 0, acceptance: [], boundaries: { allowPaths: ["docs/", "LESSONS.md"], forbidPaths: [] }, riskLevel: "low", createdBy: "goal-agent", createdAt: new Date().toISOString() });
        promotionGoalIds.push(goalId);
      }
      await this.store.write("lessons", lesson.id, { ...lesson, status: "promoted" });
    }
    const report: NightlyReport = { id, projectId: project.id, dateKey: date, summary: generated.summary, dream: generated.dream, lessons, doneRight: generated.doneRight, promotionGoalIds };
    await this.store.write("nightly", id, report);
    await this.store.write("nightly-locks", id, { id, status: "confirmed", completedAt: new Date().toISOString() });
    return report;
  }
}
