import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { GoalSpec, StoredEvent } from "../../shared/model";
import { GoalRecordSchema } from "../../shared/model";
import { StateStore } from "../state/store";
import { GoalService } from "./service";

let store: StateStore;
let service: GoalService;
const clock = () => "2026-12-01T00:00:00.000Z";
const spec: GoalSpec = {
  title: "Export", problem: "No export", desiredOutcome: "CSV", nonGoals: [], users: [], constraints: [],
  acceptanceCriteria: [{ id: "ac1", description: "tests pass", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
  allowedPaths: ["src/export.ts"], forbiddenPaths: [".env"], requiredEvidence: ["test"], manualApprovalTriggers: [],
};
beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "goal-service-")));
  service = new GoalService({ store, clock });
});

describe("GoalService", () => {
  it("creates in clarifying state and audits paseo-client", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    expect(goal.status).toBe("clarifying");
    expect((await store.list<StoredEvent>("events")).at(-1)).toMatchObject({ actor: "paseo-client", action: "goal.create" });
  });
  it("rejects confirmation without a structured spec", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    await expect(service.confirm(goal.id, {} as GoalSpec)).rejects.toThrow(/awaiting-confirmation|spec/i);
  });
  it("requires an awaiting-confirmation proposal before confirming", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    await expect(service.confirm(goal.id, spec)).rejects.toThrow(/awaiting-confirmation/i);
    await service.propose(goal.id, spec);
    expect((await service.confirm(goal.id, spec)).status).toBe("approved");
  });
  it("pauses without directly mutating status and resumes", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    expect((await service.pause(goal.id)).status).toBe("paused");
    expect((await service.resume(goal.id)).status).toBe("clarifying");
    expect((await store.list<StoredEvent>("events")).find((event) => event.action === "goal.pause")).toMatchObject({ actor: "paseo-client", action: "goal.pause" });
  });
  it("returns a proposed spec to clarification without approving it", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    expect((await service.requestChanges(goal.id)).status).toBe("clarifying");
    await expect(service.confirm(goal.id, spec)).rejects.toThrow(/awaiting-confirmation/i);
  });
  it("resumes a permission-blocked run and expires its old lease", async () => {
    const goal = GoalRecordSchema.parse({ ...(await service.create({ projectId: "project_1", rawInput: "Add export" })), status: "blocked", resumeStatus: "running" });
    await store.write("goals", goal.id, goal);
    await store.write("locks", goal.id, { executionId: "old", goalId: goal.id, step: "run", leaseExpiresAt: "2099-01-01T00:00:00.000Z", status: "confirmed" });
    expect((await service.approveRisk(goal.id, "approve", "Handled in Paseo")).status).toBe("running");
    expect(await store.read("locks", goal.id)).toMatchObject({ status: "unknown", leaseExpiresAt: "1970-01-01T00:00:00.000Z" });
  });
  it("does not approve risk on a non-blocked goal", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    await expect(service.approveRisk(goal.id, "approve", "looks safe")).rejects.toThrow(/blocked/i);
  });
  it("persists a batch draft without approving or invoking the agent", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    const questionnaire = { schemaVersion: 1 as const, questions: [{ id: "q1", title: "Format?", firstPrinciples: "Interoperability", decisionImpact: "Changes export", kind: "single" as const, options: [{ id: "csv", label: "CSV", benefits: "Simple", costs: "No types", risks: "Limited" }, { id: "json", label: "JSON", benefits: "Typed", costs: "Complex", risks: "Limited" }], recommendedOptionId: "csv", recommendationReason: "Simple first", reversibility: "easy" as const, required: true }] };
    await store.write("goals", goal.id, { ...goal, questionnaire, clarificationPhase: "answering" });
    const answers = [{ questionId: "q1", selectedOptionIds: ["json"], customResponse: "JSON", skipped: false }];
    expect((await service.saveQuestionnaireDraft(goal.id, answers)).status).toBe("clarifying");
    expect((await service.get(goal.id)).questionnaireAnswers).toEqual(answers);
    expect((await store.list<StoredEvent>("events")).some((event) => event.action === "goal.saveQuestionnaireAnswers")).toBe(false);
  });
  it("keeps user-edited understanding with the confirmed spec hash", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    const edited = { ...spec, title: "Edited export" };
    const confirmed = await service.confirm(goal.id, edited, "paseo-client", undefined, { restatement: "My edited understanding", assumptions: ["No XML"] });
    expect(confirmed.restatement).toBe("My edited understanding");
    expect(confirmed.assumptions).toEqual(["No XML"]);
    expect(confirmed.goalUnderstanding?.spec.title).toBe("Edited export");
    expect(confirmed.specHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("returns a ready understanding to the existing questionnaire for explicit rework", async () => {
    const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    const reworked = await service.requestChanges(goal.id);
    expect(reworked.status).toBe("clarifying");
    expect(reworked.goalUnderstanding).toBeUndefined();
  });
});
