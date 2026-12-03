import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { GoalSpec, StoredEvent } from "../../shared/model";
import { GoalRecordSchema } from "../../shared/model";
import { StateStore } from "../state/store";
import { GoalService } from "./service";
import { workflowBootstrapSpec } from "../projects/workflow";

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
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    expect(goal.status).toBe("clarifying");
    expect((await store.list<StoredEvent>("events")).at(-1)).toMatchObject({ actor: "paseo-client", action: "goal.create" });
  });
  it("persists an explicit Paseo provider/model override on the Goal", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export", provider: "custom/model/4" });
    expect(goal.provider).toBe("custom/model/4");
    expect(await store.read("goals", goal.id)).toMatchObject({ provider: "custom/model/4" });
  });
  it("persists workflow bootstrap ownership and rejects scope expansion on confirmation", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Initialize workflow", workflowBootstrap: true });
    expect(goal).toMatchObject({ workflowBootstrap: true, kind: "maintenance" });
    const bootstrap = workflowBootstrapSpec();
    await service.propose(goal.id, bootstrap);
    expect((await service.get(goal.id)).workflowBootstrap).toBe(true);
    await expect(service.confirm(goal.id, { ...bootstrap, allowedPaths: ["src/"] })).rejects.toThrow(/canonical scope/);
    await expect(service.confirm(goal.id, { ...bootstrap, acceptanceCriteria: [] })).rejects.toThrow(/canonical scope/);
    expect(await service.confirm(goal.id, bootstrap)).toMatchObject({ status: "approved", workflowBootstrap: true });
  });
  it("rejects confirmation without a structured spec", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await expect(service.confirm(goal.id, {} as GoalSpec)).rejects.toThrow(/awaiting-confirmation|spec/i);
  });
  it("requires an awaiting-confirmation proposal before confirming", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await expect(service.confirm(goal.id, spec)).rejects.toThrow(/awaiting-confirmation/i);
    await service.propose(goal.id, spec);
    expect((await service.confirm(goal.id, spec)).status).toBe("approved");
  });
  it("pauses without directly mutating status and resumes", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    expect((await service.pause(goal.id)).status).toBe("paused");
    expect((await service.resume(goal.id)).status).toBe("clarifying");
    expect((await store.list<StoredEvent>("events")).find((event) => event.action === "goal.pause")).toMatchObject({ actor: "paseo-client", action: "goal.pause" });
  });
  it("returns a proposed spec to clarification without approving it", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    await store.write("goals", goal.id, { ...(await service.get(goal.id)), restatement: "Keep export focused on CSV." });
    const reworked = await service.requestChanges(goal.id);
    expect(reworked).toMatchObject({
      status: "clarifying",
      clarificationPhase: "answering",
      restatement: "Keep export focused on CSV.",
    });
    expect(reworked.questionnaire).toBeUndefined();
    await expect(service.confirm(goal.id, spec)).rejects.toThrow(/awaiting-confirmation/i);
  });
  it("resumes a permission-blocked run and expires its old lease", async () => {
    const goal = GoalRecordSchema.parse({ ...(await service.create({ workspaceId: "wks_a", rawInput: "Add export" })), status: "blocked", resumeStatus: "running" });
    await store.write("goals", goal.id, goal);
    await store.write("locks", goal.id, { executionId: "old", goalId: goal.id, step: "run", leaseExpiresAt: "2099-01-01T00:00:00.000Z", status: "confirmed" });
    expect((await service.approveRisk(goal.id, "approve", "Handled in Paseo")).status).toBe("running");
    expect(await store.read("locks", goal.id)).toMatchObject({ status: "unknown", leaseExpiresAt: "1970-01-01T00:00:00.000Z" });
  });
  it("does not approve risk on a non-blocked goal", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await expect(service.approveRisk(goal.id, "approve", "looks safe")).rejects.toThrow(/blocked/i);
  });
  it("persists a batch draft without approving or invoking the agent", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    const questionnaire = { schemaVersion: 1 as const, questions: [{ id: "q1", title: "Format?", firstPrinciples: "Interoperability", decisionImpact: "Changes export", kind: "single" as const, options: [{ id: "csv", label: "CSV", benefits: "Simple", costs: "No types", risks: "Limited" }, { id: "json", label: "JSON", benefits: "Typed", costs: "Complex", risks: "Limited" }], recommendedOptionId: "csv", recommendationReason: "Simple first", reversibility: "easy" as const, required: true }] };
    await store.write("goals", goal.id, { ...goal, questionnaire, clarificationPhase: "answering" });
    const answers = [{ questionId: "q1", selectedOptionIds: ["json"], customResponse: "JSON", skipped: false }];
    expect((await service.saveQuestionnaireDraft(goal.id, answers)).status).toBe("clarifying");
    expect((await service.get(goal.id)).questionnaireAnswers).toEqual(answers);
    expect((await store.list<StoredEvent>("events")).some((event) => event.action === "goal.saveQuestionnaireAnswers")).toBe(false);
  });
  it("keeps user-edited understanding with the confirmed spec hash", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    const edited = { ...spec, title: "Edited export" };
    const confirmed = await service.confirm(goal.id, edited, "paseo-client", undefined, { restatement: "My edited understanding", assumptions: ["No XML"] });
    expect(confirmed.restatement).toBe("My edited understanding");
    expect(confirmed.assumptions).toEqual(["No XML"]);
    expect(confirmed.goalUnderstanding?.spec.title).toBe("Edited export");
    expect(confirmed.specHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("returns a ready understanding to the existing questionnaire for explicit rework", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    const reworked = await service.requestChanges(goal.id);
    expect(reworked.status).toBe("clarifying");
    expect(reworked.goalUnderstanding).toBeUndefined();
  });
  it("keeps a clarification summary until the user edits the title", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await store.write("goals", goal.id, { ...goal, status: "awaiting-confirmation", summary: "导出 CSV 账本", pendingSpec: spec });
    const confirmed = await service.confirm(goal.id, spec, "paseo-client", undefined, { restatement: "Export the ledger", assumptions: [] });
    expect(confirmed.summary).toBe("导出 CSV 账本");
  });
  it("syncs the summary with a title the user edited", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await store.write("goals", goal.id, { ...goal, status: "awaiting-confirmation", summary: "导出 CSV 账本", pendingSpec: spec });
    const edited = { ...spec, title: "Ship a monthly ledger export" };
    const confirmed = await service.confirm(goal.id, edited, "paseo-client", undefined, { restatement: "Export the ledger", assumptions: [] });
    // The old summary must not keep describing a Goal the user renamed.
    expect(confirmed.summary).toBe("Ship a monthly ledger export");
    expect(confirmed.spec?.title).toBe("Ship a monthly ledger export");
  });
  it("drops a stale summary when a specification is proposed directly", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await store.write("goals", goal.id, { ...goal, summary: "导出 CSV 账本" });
    const proposed = await service.propose(goal.id, spec);
    expect(proposed.summary).toBeUndefined();
  });
});

describe("GoalService workspace ownership", () => {
  it("creates a v2 goal owned by the selected workspace", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Ship feature" });
    expect(goal.schemaVersion).toBe(2);
    expect(goal.workspaceId).toBe("wks_a");
    expect("projectId" in goal).toBe(false);
  });
  it("rejects creation without a workspace", async () => {
    await expect(service.create({ workspaceId: " ", rawInput: "Ship feature" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
  it("does not return another workspace's goal", async () => {
    const goalB = await service.create({ workspaceId: "wks_b", rawInput: "Other goal" });
    await expect(service.get(goalB.id, "wks_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await service.get(goalB.id)).toMatchObject({ id: goalB.id, workspaceId: "wks_b" });
  });
  it("lists only the requested workspace", async () => {
    const goalA = await service.create({ workspaceId: "wks_a", rawInput: "Goal A" });
    await service.create({ workspaceId: "wks_b", rawInput: "Goal B" });
    const ids = (await service.list("wks_a")).map((goal) => goal.id);
    expect(ids).toEqual([goalA.id]);
  });
  /**
   * Phase 4 final contract: no new record carries a legacy `projectId`. `GoalRecordV2` keeps the
   * field optional only so a pre-migration record stays parseable, so the proof has to be that the
   * *persisted* record has no such key — not merely that the schema allows its absence.
   */
  it("does not write new records with legacy projectId", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "x" });
    expect(goal.projectId).toBeUndefined();
    const stored = await store.read<Record<string, unknown>>("goals", goal.id);
    expect(stored).not.toHaveProperty("projectId");
    // Every later mutation re-writes the record; none of them may reintroduce the legacy field.
    await service.propose(goal.id, spec);
    await service.confirm(goal.id, spec);
    await service.pause(goal.id);
    expect(await store.read<Record<string, unknown>>("goals", goal.id)).not.toHaveProperty("projectId");
  });

  it("keeps legacy v1 goals readable in the global read only", async () => {
    const legacy = GoalRecordSchema.parse({ schemaVersion: 1, id: "goal_v1", projectId: "project_1", status: "draft", rawInput: "Legacy", createdAt: clock() });
    await store.write("goals", legacy.id, legacy);
    const read = await service.get(legacy.id);
    expect(read.schemaVersion).toBe(1);
    expect((await service.list()).map((goal) => goal.id)).toContain(legacy.id);
    expect((await service.list("wks_a")).map((goal) => goal.id)).not.toContain(legacy.id);
    await expect(service.get(legacy.id, "wks_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
