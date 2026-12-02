import { randomUUID } from "node:crypto";
import type { GoalRecord, LessonRecord, StoredEvent } from "../../shared/model";
import { GoalRecordSchema, goalOwnerId, lessonOwnerId } from "../../shared/model";
import type { WorkspaceConfig } from "../../shared/workspace";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";

export type LessonCandidate = { rule: string; reason: string; evidenceRefs: string[]; fixRefs?: string[] };
export type NightlyReport = { id: string; workspaceId: string; dateKey: string; summary: string; dream: string; lessons: LessonRecord[]; doneRight: string[]; promotionGoalIds: string[] };

export function localDateKey(instant: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instant));
}

export function mergeLesson(existing: LessonRecord | null, candidate: LessonCandidate, date: string): LessonRecord {
  const lesson = existing ?? { schemaVersion: 1, id: `lesson_${randomUUID()}`, workspaceId: "legacy", rule: candidate.rule.trim(), reason: candidate.reason, evidenceRefs: [], fixRefs: [], doneRight: [], seenDates: [], status: "candidate" as const };
  return { ...lesson, seenDates: [...new Set([...lesson.seenDates, date])].sort(), evidenceRefs: [...new Set([...lesson.evidenceRefs, ...candidate.evidenceRefs])], fixRefs: [...new Set([...lesson.fixRefs, ...(candidate.fixRefs ?? [])])] };
}

export function shouldPromote(lesson: LessonRecord): boolean {
  return new Set(lesson.seenDates).size >= 3;
}

export type NightlyGenerator = (input: { workspace: WorkspaceConfig; dateKey: string; events: StoredEvent[] }) => Promise<{ summary: string; dream: string; candidates: LessonCandidate[]; doneRight: string[] }>;

export class NightlyRunner {
  private inFlight = new Map<string, Promise<NightlyReport>>();
  constructor(private store: StateStore, private generate: NightlyGenerator) {}

  async run(workspace: WorkspaceConfig, date: string): Promise<NightlyReport> {
    // Filename keys are always `workspaceStateKey(workspace.workspaceId)`: Workspace IDs are
    // opaque and may be path-like, so raw IDs appear only inside record fields (`workspaceId`),
    // never in the StateStore filename key.
    const id = `${workspaceStateKey(workspace.workspaceId)}-${date}`;
    const active = this.inFlight.get(id);
    if (active) return active;
    const work = this.runOnce(workspace, date, id);
    this.inFlight.set(id, work);
    try { return await work; } finally { this.inFlight.delete(id); }
  }

  /** Resolves runtime event ownership: explicit Workspace first, then the owned Goal it references. */
  private eventOwner(event: StoredEvent, ownerByGoalId: Map<string, string>): string | undefined {
    // Raw pre-schema events may predate the `details` default. They are ownerless unless their
    // explicitly owned Goal supplies the Workspace; legacy `projectId` is never runtime ownership.
    const details = event.details ?? {};
    const direct = details.workspaceId;
    if (typeof direct === "string" && direct) return direct;
    return event.goalId ? ownerByGoalId.get(event.goalId) : undefined;
  }

  private async runOnce(workspace: WorkspaceConfig, date: string, id: string): Promise<NightlyReport> {
    const existing = await this.store.read<NightlyReport>("nightly", id);
    if (existing) return existing;
    // `workspaceId` is recorded explicitly: the lock's filename key is a `workspaceStateKey`
    // digest, which is not an owner identity, so without this field the migration's key-prefix
    // fallback would read the digest as a legacy project and offer it for mapping.
    await this.store.write("nightly-locks", id, { id, workspaceId: workspace.workspaceId, status: "running", startedAt: new Date().toISOString() });
    const goals = await this.store.list<GoalRecord>("goals");
    const ownerByGoalId = new Map<string, string>(goals.flatMap((goal) => {
      const owner = goalOwnerId(goal);
      return owner ? [[goal.id, owner] as const] : [];
    }));
    const events = (await this.store.list<StoredEvent>("events"))
      .filter((event) => localDateKey(event.at, workspace.timezone) === date && this.eventOwner(event, ownerByGoalId) === workspace.workspaceId);
    const generated = await this.generate({ workspace, dateKey: date, events });
    // Lessons are merged only within the running Workspace: a same-rule lesson from another
    // Workspace stays untouched so reports and promotion never leak across Workspaces.
    const owned = (await this.store.list<LessonRecord>("lessons")).filter((lesson) => lessonOwnerId(lesson) === workspace.workspaceId);
    for (const candidate of generated.candidates) {
      const index = owned.findIndex((lesson) => lesson.rule.replace(/\s+/g, " ").trim().toLowerCase() === candidate.rule.replace(/\s+/g, " ").trim().toLowerCase());
      const merged = mergeLesson(index >= 0 ? owned[index] : null, candidate, date);
      merged.workspaceId = workspace.workspaceId;
      if (index >= 0) owned[index] = merged; else owned.push(merged);
      await this.store.write("lessons", merged.id, merged);
    }
    const promotionGoalIds: string[] = [];
    for (const lesson of owned.filter((item) => shouldPromote(item) && item.status === "candidate")) {
      const goalId = `lesson_promotion_${lesson.id}`;
      if (!(await this.store.read("goals", goalId))) {
        // Parsed through `GoalRecordSchema` rather than written as a literal: every other reader of
        // the `goals` collection (`GoalService.get`/`list`, the Scheduler, the Workspace migration)
        // parses it through the same schema, so a literal missing the schema's defaults would throw
        // on the next read. Parsing here applies them at the write instead.
        await this.store.write("goals", goalId, GoalRecordSchema.parse({
          schemaVersion: 2, id: goalId, workspaceId: workspace.workspaceId, parentGoalId: workspace.workspaceId,
          kind: "maintenance", status: "awaiting-confirmation", rawInput: `Propose a rule update for: ${lesson.rule}`,
          specRevision: 0, acceptance: [], boundaries: { allowPaths: ["docs/", "LESSONS.md"], forbidPaths: [] },
          riskLevel: "low", createdBy: "goal-agent", createdAt: new Date().toISOString(),
        }));
        promotionGoalIds.push(goalId);
      }
      await this.store.write("lessons", lesson.id, { ...lesson, status: "promoted" });
    }
    const report: NightlyReport = { id, workspaceId: workspace.workspaceId, dateKey: date, summary: generated.summary, dream: generated.dream, lessons: owned, doneRight: generated.doneRight, promotionGoalIds };
    await this.store.write("nightly", id, report);
    await this.store.write("nightly-locks", id, { id, workspaceId: workspace.workspaceId, status: "confirmed", completedAt: new Date().toISOString() });
    return report;
  }
}
