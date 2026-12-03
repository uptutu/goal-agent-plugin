import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalRecord, GoalSpec, StoredEvent } from "../../shared/model";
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
  it("records risk approval without resuming execution or rewriting its lock", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Add export" })),
      status: "blocked",
      resumeStatus: "running",
      specHash: "new-spec",
    });
    await store.write("goals", goal.id, goal);
    const oldLock = { executionId: "old", goalId: goal.id, step: "run", leaseExpiresAt: "2099-01-01T00:00:00.000Z", status: "confirmed" as const };
    await store.write("locks", goal.id, oldLock);
    await store.write("runs", "old", {
      id: "old", goalId: goal.id, attempt: 1, status: "failed", specHash: "old-spec",
      currentStep: "implement", startedAt: clock(), finishedAt: clock(),
    });
    const approved = await service.approveRisk(goal.id, "approve", "Handled in Paseo");
    expect(approved).toMatchObject({ status: "blocked", resumeStatus: "running", riskApproval: { decision: "approve" } });
    expect(await store.read("locks", goal.id)).toEqual(oldLock);
    expect(await store.read<GoalRecord>("goals", goal.id)).toMatchObject({ status: "blocked", riskApproval: { decision: "approve" } });
  });
  it("archives and restores a stopped goal without changing its execution status", async () => {
    const created = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    const stopped = GoalRecordSchema.parse({ ...created, status: "failed", resumeStatus: "running" });
    await store.write("goals", created.id, stopped);

    const archived = await service.organize(created.id, "archive", "wks_a");
    expect(archived).toMatchObject({ status: "failed", resumeStatus: "running", archivedAt: clock() });
    expect(archived.deletedAt).toBeUndefined();
    const repeated = await service.organize(created.id, "archive", "wks_a");
    expect(repeated.revision).toBe(archived.revision);

    const restored = await service.organize(created.id, "restore", "wks_a");
    expect(restored).toMatchObject({ status: "failed", resumeStatus: "running" });
    expect(restored.archivedAt).toBeUndefined();
    expect(restored.deletedAt).toBeUndefined();
  });
  it("only trashes stopped goals and scopes organization to the owning project", async () => {
    const running = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Running goal" })),
      status: "running",
    });
    await store.write("goals", running.id, running);
    await expect(service.organize(running.id, "trash", "wks_a")).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await expect(service.organize(running.id, "trash", "wks_b")).rejects.toMatchObject({ code: "NOT_FOUND" });

    const canceled = GoalRecordSchema.parse({ ...running, status: "canceled", resumeStatus: "running" });
    await store.write("goals", running.id, canceled);
    const trashed = await service.organize(running.id, "trash", "wks_a");
    expect(trashed).toMatchObject({ status: "canceled", resumeStatus: "running", deletedAt: clock() });
    expect(trashed.archivedAt).toBeUndefined();
  });
  it.each(["archive", "trash", "restore"] as const)("repairs a failed %s audit by durable transition identity", async action => {
    let now = "2026-12-03T00:00:00.000Z";
    const timedService = new GoalService({ store, clock: () => now });
    let goal = GoalRecordSchema.parse({
      ...(await timedService.create({ workspaceId: "wks_a", rawInput: `${action} audit repair` })),
      status: "failed",
      resumeStatus: "verifying",
    });
    await store.write("goals", goal.id, goal);
    if (action === "restore") {
      goal = await timedService.organize(goal.id, "archive", "wks_a");
    }

    const compareAndSwap = store.compareAndSwap.bind(store);
    let failAudit = true;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "events" && (value as StoredEvent).action === `goal.${action}` && failAudit) {
        failAudit = false;
        throw new Error("audit store unavailable");
      }
      return compareAndSwap(collection, id, matches, value);
    });

    await expect(timedService.organize(goal.id, action, "wks_a")).rejects.toThrow("audit store unavailable");
    const persisted = await timedService.get(goal.id, "wks_a", { includeHidden: true });
    expect(persisted.organizationTransition).toMatchObject({ action });
    now = "2026-12-03T01:00:00.000Z";
    await expect(timedService.organize(goal.id, action, "wks_a")).resolves.toMatchObject({
      organizationTransition: persisted.organizationTransition,
    });
    const events = (await store.list<StoredEvent>("events")).filter(event => event.action === `goal.${action}`);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      at: persisted.organizationTransition?.at,
      result: persisted.organizationTransition?.result,
      details: { transitionId: persisted.organizationTransition?.id },
    });
  });
  it("does not infer a missing organization audit from visibility or revision alone", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Legacy archived goal" })),
      status: "failed",
      archivedAt: clock(),
    });
    await store.write("goals", goal.id, goal);

    const result = await service.organize(goal.id, "archive", "wks_a");

    expect(result.revision).toBe(goal.revision);
    expect(result.organizationTransition).toBeUndefined();
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.archive")).toHaveLength(0);
  });
  it("repairs a pending organization audit before replacing its transition identity", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Replace archive with trash" })),
      status: "failed",
    });
    await store.write("goals", goal.id, goal);
    const compareAndSwap = store.compareAndSwap.bind(store);
    let failArchiveAudit = true;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "events" && (value as StoredEvent).action === "goal.archive" && failArchiveAudit) {
        failArchiveAudit = false;
        throw new Error("audit store unavailable");
      }
      return compareAndSwap(collection, id, matches, value);
    });

    await expect(service.organize(goal.id, "archive", "wks_a")).rejects.toThrow("audit store unavailable");
    const archiveTransition = (await service.get(goal.id, "wks_a", { includeHidden: true })).organizationTransition;
    await expect(service.organize(goal.id, "trash", "wks_a")).resolves.toMatchObject({ deletedAt: clock() });

    const events = await store.list<StoredEvent>("events");
    expect(events.filter(event => event.action === "goal.archive")).toMatchObject([
      { details: { transitionId: archiveTransition?.id } },
    ]);
    expect(events.filter(event => event.action === "goal.trash")).toHaveLength(1);
  });
  it("keeps one stop audit identity across organization changes and preserves its first timestamp", async () => {
    let now = "2026-12-03T00:00:00.000Z";
    const timedService = new GoalService({ store, clock: () => now });
    const goal = GoalRecordSchema.parse({
      ...(await timedService.create({ workspaceId: "wks_a", rawInput: "Stop audit identity" })),
      status: "failed",
      resumeStatus: "verifying",
    });
    await store.write("goals", goal.id, goal);

    const canceled = await timedService.cancel(goal.id);
    const firstEvent = (await store.list<StoredEvent>("events")).find(event => event.action === "goal.cancel");
    now = "2026-12-03T00:01:00.000Z";
    await timedService.organize(goal.id, "archive", "wks_a");
    await timedService.organize(goal.id, "restore", "wks_a");
    const repeated = await timedService.cancel(goal.id);

    expect(repeated.stopTransition).toEqual(canceled.stopTransition);
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.cancel")).toEqual([firstEvent]);
    expect(firstEvent).toMatchObject({
      at: "2026-12-03T00:00:00.000Z",
      details: { transitionId: canceled.stopTransition?.id },
    });
  });
  it("repairs the winning stop audit when a different stop action is retried", async () => {
    let now = "2026-12-03T00:00:00.000Z";
    const timedService = new GoalService({ store, clock: () => now });
    const goal = GoalRecordSchema.parse({
      ...(await timedService.create({ workspaceId: "wks_a", rawInput: "Repair winning stop" })),
      status: "failed",
    });
    await store.write("goals", goal.id, goal);
    const compareAndSwap = store.compareAndSwap.bind(store);
    let failAudit = true;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "events" && (value as StoredEvent).action === "goal.cancel" && failAudit) {
        failAudit = false;
        throw new Error("audit store unavailable");
      }
      return compareAndSwap(collection, id, matches, value);
    });

    await expect(timedService.cancel(goal.id)).rejects.toThrow("audit store unavailable");
    const winner = await timedService.get(goal.id);
    now = "2026-12-03T01:00:00.000Z";
    await expect(timedService.reject(goal.id)).resolves.toMatchObject({ status: "canceled" });

    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.cancel")).toMatchObject([
      { at: winner.stopTransition?.at, result: "canceled", details: { transitionId: winner.stopTransition?.id } },
    ]);
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.reject")).toHaveLength(0);
  });
  it("repairs a restore audit with its original result after cancellation", async () => {
    let now = "2026-12-03T00:00:00.000Z";
    const timedService = new GoalService({ store, clock: () => now });
    const created = await timedService.create({ workspaceId: "wks_a", rawInput: "Repair restore audit" });
    const goal = GoalRecordSchema.parse({ ...created, status: "failed" });
    await store.write("goals", goal.id, goal);
    await timedService.organize(goal.id, "archive", "wks_a");
    const compareAndSwap = store.compareAndSwap.bind(store);
    let failAudit = true;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "events" && (value as StoredEvent).action === "goal.restore" && failAudit) {
        failAudit = false;
        throw new Error("audit store unavailable");
      }
      return compareAndSwap(collection, id, matches, value);
    });

    await expect(timedService.organize(goal.id, "restore", "wks_a")).rejects.toThrow("audit store unavailable");
    const restored = await timedService.get(goal.id, "wks_a", { includeHidden: true });
    now = "2026-12-03T01:00:00.000Z";
    await timedService.cancel(goal.id);
    await timedService.organize(goal.id, "restore", "wks_a");

    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.restore")).toMatchObject([
      { at: restored.organizationTransition?.at, result: "failed", details: { transitionId: restored.organizationTransition?.id } },
    ]);
  });
  it.each(["pause", "cancel", "reject"] as const)("atomically invalidates a pending recovery request on %s", async action => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: `Stop pending recovery with ${action}` })),
      status: "ready",
      specHash: "spec-current",
      recoveryRequest: {
        id: `request_${action}`,
        action: "retry-implementation",
        sourceRunId: "run_old",
        targetRunId: "run_new",
        requestedAt: clock(),
        specHash: "spec-current",
      },
    });
    await store.write("goals", goal.id, goal);

    const stopped = action === "pause"
      ? await service.pause(goal.id)
      : action === "cancel"
        ? await service.cancel(goal.id)
        : await service.reject(goal.id);

    expect(stopped.revision).toBe(goal.revision + 1);
    expect(stopped.recoveryRequest).toBeUndefined();
    const persisted = await store.read<GoalRecord>("goals", goal.id);
    expect(persisted?.revision).toBe(goal.revision + 1);
    expect(persisted?.recoveryRequest).toBeUndefined();
  });
  it("rejects legacy resume for a goal with a stale execution run binding", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Prevent legacy execution resume" })),
      status: "paused",
      resumeStatus: "running",
      specHash: "current-spec",
    });
    await store.write("goals", goal.id, goal);
    await store.write("runs", "stale-run", {
      id: "stale-run",
      goalId: goal.id,
      attempt: 1,
      status: "failed",
      specHash: "old-spec",
      currentStep: "implement",
      startedAt: clock(),
      finishedAt: clock(),
    });

    await expect(service.resume(goal.id)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(await service.get(goal.id)).toMatchObject({ status: "paused", resumeStatus: "running" });
  });
  it("preserves the actual stage when a goal is canceled from paused", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Pause and cancel" })),
      status: "paused",
      resumeStatus: "verifying",
    });
    await store.write("goals", goal.id, goal);
    expect(await service.cancel(goal.id)).toMatchObject({ status: "canceled", resumeStatus: "verifying" });
  });
  it("does not rewrite revision or audit on a repeated cancellation", async () => {
    const created = await service.create({ workspaceId: "wks_a", rawInput: "Cancel once" });
    const stopped = GoalRecordSchema.parse({ ...created, status: "blocked", resumeStatus: "running" });
    await store.write("goals", created.id, stopped);
    const canceled = await service.cancel(created.id);
    const repeated = await service.cancel(created.id);
    expect(canceled).toMatchObject({ status: "canceled", resumeStatus: "running" });
    expect(repeated.revision).toBe(canceled.revision);
    expect((await store.list<StoredEvent>("events")).filter((event) => event.action === "goal.cancel")).toHaveLength(1);
  });
  it("does not let a stale resume overwrite a concurrent archive", async () => {
    let allowReads: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => { allowReads = resolve; });
    let goalReads = 0;
    let goalId = "";
    class ReadBarrierStore extends StateStore {
      override async read<T>(collection: string, id: string): Promise<T | null> {
        const value = await super.read<T>(collection, id);
        if (collection === "goals" && id === goalId && goalReads < 2) {
          goalReads += 1;
          if (goalReads === 2) allowReads();
          await bothRead;
        }
        return value;
      }
    }
    const barrierStore = new ReadBarrierStore(store.root);
    const barrierService = new GoalService({ store: barrierStore, clock });
    const created = await barrierService.create({ workspaceId: "wks_a", rawInput: "Resume race" });
    goalId = created.id;
    const paused = GoalRecordSchema.parse({ ...created, status: "paused", resumeStatus: "approved" });
    await barrierStore.write("goals", goalId, paused);

    const results = await Promise.allSettled([
      barrierService.resume(goalId),
      barrierService.organize(goalId, "archive", "wks_a"),
    ]);
    const final = await barrierService.get(goalId, "wks_a", { includeHidden: true });
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    if (final.archivedAt) expect(final.status).toBe("paused");
    else expect(final.status).toBe("approved");
  });
  it("rejects direct lifecycle execution on hidden goals", async () => {
    const created = await service.create({ workspaceId: "wks_a", rawInput: "Hidden goal" });
    const hidden = GoalRecordSchema.parse({ ...created, status: "paused", resumeStatus: "running", archivedAt: clock() });
    await store.write("goals", created.id, hidden);
    await expect(service.resume(created.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.approveRisk(created.id, "approve", "resume")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("does not approve risk on a non-blocked goal", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await expect(service.approveRisk(goal.id, "approve", "looks safe")).rejects.toThrow(/blocked/i);
  });
  it("allows an explicit risk decision revision without resuming a blocked goal", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Revise risk decision" })),
      status: "blocked",
      resumeStatus: "running",
    });
    await store.write("goals", goal.id, goal);

    const rejected = await service.approveRisk(goal.id, "reject", "Needs another review");
    const approved = await service.approveRisk(goal.id, "approve", "Reviewed the revised plan");

    expect(rejected).toMatchObject({ status: "blocked", riskApproval: { decision: "reject" } });
    expect(approved).toMatchObject({
      status: "blocked",
      resumeStatus: "running",
      riskApproval: { decision: "approve", reason: "Reviewed the revised plan" },
    });
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.approveRisk")).toHaveLength(2);
  });
  it("repairs a persisted risk approval audit without replacing execution state", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Approve interrupted run" })),
      status: "blocked",
      resumeStatus: "running",
    });
    await store.write("goals", goal.id, goal);
    const oldLock = { executionId: "expired", goalId: goal.id, step: "run", leaseExpiresAt: "1970-01-01T00:00:00.000Z", status: "unknown" as const };
    await store.write("locks", goal.id, oldLock);
    const compareAndSwap = store.compareAndSwap.bind(store);
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      const saved = await compareAndSwap(collection, id, matches, value);
      if (collection === "goals" && id === goal.id && (value as GoalRecord).riskApproval) {
        await store.write("locks", goal.id, { ...oldLock, executionId: "scheduler-owned", status: "pending", leaseExpiresAt: "2099-01-01T00:00:00.000Z" });
      }
      return saved;
    });

    await expect(service.approveRisk(goal.id, "approve", "Reviewed")).resolves.toMatchObject({ status: "blocked", riskApproval: { decision: "approve" } });
    await expect(service.approveRisk(goal.id, "approve", "Reviewed")).resolves.toMatchObject({ status: "blocked", riskApproval: { decision: "approve" } });
    await expect(service.approveRisk(goal.id, "reject", "Reviewed")).resolves.toMatchObject({ status: "blocked", riskApproval: { decision: "reject" } });
    expect(await store.read("locks", goal.id)).toMatchObject({ executionId: "scheduler-owned", status: "pending" });
    expect(await service.get(goal.id)).toMatchObject({ status: "blocked", resumeStatus: "running" });
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.approveRisk")).toHaveLength(2);
  });
  it("repairs a stop audit event after its first append fails", async () => {
    const goal = GoalRecordSchema.parse({
      ...(await service.create({ workspaceId: "wks_a", rawInput: "Cancel audit repair" })),
      status: "failed",
      resumeStatus: "verifying",
    });
    await store.write("goals", goal.id, goal);
    const compareAndSwap = store.compareAndSwap.bind(store);
    let failStopAudit = true;
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      if (collection === "events" && (value as StoredEvent).action === "goal.cancel" && failStopAudit) {
        failStopAudit = false;
        throw new Error("audit store unavailable");
      }
      return compareAndSwap(collection, id, matches, value);
    });
    await expect(service.cancel(goal.id)).rejects.toThrow("audit store unavailable");
    expect(await service.cancel(goal.id)).toMatchObject({ status: "canceled", resumeStatus: "verifying" });
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.cancel")).toHaveLength(1);
  });
  it("lets concurrent stop requests return the winning state with one audit", async () => {
    const created = await service.create({ workspaceId: "wks_a", rawInput: "Concurrent stop" });
    const blocked = GoalRecordSchema.parse({ ...created, status: "blocked", resumeStatus: "running" });
    await store.write("goals", created.id, blocked);
    const outcomes = await Promise.all([service.cancel(created.id), service.reject(created.id)]);
    expect(outcomes.every(goal => goal.status === outcomes[0]?.status)).toBe(true);
    expect(["canceled", "rejected"]).toContain(outcomes[0]?.status);
    expect((await store.list<StoredEvent>("events")).filter(event => ["goal.cancel", "goal.reject"].includes(event.action))).toHaveLength(1);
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
  it("deduplicates only confirmations with the same understanding", async () => {
    const goal = await service.create({ workspaceId: "wks_a", rawInput: "Add export" });
    await service.propose(goal.id, spec);
    const understanding = { restatement: "Export the agreed ledger", assumptions: ["CSV only"] };
    const confirmed = await service.confirm(goal.id, spec, "paseo-client", undefined, understanding);
    const repeated = await service.confirm(goal.id, spec, "paseo-client", undefined, understanding);

    expect(repeated.revision).toBe(confirmed.revision);
    await expect(service.confirm(goal.id, spec, "paseo-client", undefined, {
      ...understanding,
      restatement: "Export a different ledger",
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await expect(service.confirm(goal.id, spec, "paseo-client", undefined, {
      ...understanding,
      assumptions: ["CSV and JSON"],
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect((await store.list<StoredEvent>("events")).filter(event => event.action === "goal.confirm")).toHaveLength(1);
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
