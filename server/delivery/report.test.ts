import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DEPLOYMENT_UNSUPPORTED_REASON, DeliveryReportSchema, OPERATION_UNSUPPORTED_REASON } from "../../shared/delivery-rpc";
import type { DeliveryMemoryUsage } from "../../shared/delivery-rpc";
import type { Effect, EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import { StateStore } from "../state/store";
import { buildDeliveryReport } from "./report";

const scope = "project:v1:proj_1";
const otherScope = "project:v1:proj_2";
const at = "2026-12-03T00:00:00.000Z";
const head = "a".repeat(40);
const base = "b".repeat(40);
const merged = "c".repeat(40);
const oldHead = "d".repeat(40);

function goalFixture(overrides: Record<string, unknown> = {}): GoalRecord {
  return {
    schemaVersion: 2,
    id: "goal_1",
    workspaceId: scope,
    status: "merged",
    rawInput: "Ship the export",
    revision: 1,
    specRevision: 3,
    specHash: "spec-hash-1",
    acceptance: [],
    boundaries: { allowPaths: [], forbidPaths: [] },
    riskLevel: "low",
    createdBy: "paseo-client",
    createdAt: at,
    spec: {
      title: "Export the ledger",
      problem: "There is no export",
      desiredOutcome: "A CSV export",
      nonGoals: [],
      users: [],
      constraints: [],
      acceptanceCriteria: [
        { id: "c1", description: "the test suite passes", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true },
        { id: "c2", description: "an independent reviewer approves", kind: "independent_review", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true },
      ],
      allowedPaths: [],
      forbiddenPaths: [],
      requiredEvidence: [],
      manualApprovalTriggers: [],
    },
    mergedSha: merged,
    mergedAt: at,
    ...overrides,
  } as unknown as GoalRecord;
}

function runFixture(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schemaVersion: 1,
    id: "run_1",
    goalId: "goal_1",
    specHash: "spec-hash-1",
    attempt: 1,
    status: "merged",
    baseSha: base,
    headSha: head,
    worktreePath: "/tmp/worktree",
    verificationEvidenceIds: ["ev_c1", "ev_review"],
    ownerWorkspaceId: scope,
    agentIds: [],
    currentStep: "done",
    startedAt: at,
    finishedAt: at,
    ...overrides,
  } as WorkflowRun;
}

function evidenceFixture(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    schemaVersion: 1,
    id: "ev_c1",
    goalId: "goal_1",
    runId: "run_1",
    criterionId: "c1",
    kind: "command",
    label: "npm test",
    status: "passed",
    observedSha: head,
    createdAt: at,
    summary: "all green",
    required: true,
    ...overrides,
  };
}

function reviewFixture(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return evidenceFixture({ id: "ev_review", criterionId: "c2", kind: "review", label: "independent review", ...overrides });
}

function effectFixture(overrides: Partial<Effect> = {}): Effect {
  return { schemaVersion: 1, id: "goal_1-push", goalId: "goal_1", kind: "push", status: "confirmed", branch: "goal/goal_1", sha: head, ...overrides };
}

type Seed = {
  goals?: GoalRecord[];
  runs?: WorkflowRun[];
  evidence?: EvidenceRecord[];
  effects?: Effect[];
  memoryUsage?: DeliveryMemoryUsage[];
};

let store: StateStore;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "goal-delivery-report-"));
  store = new StateStore(root);
});

async function seed(records: Seed) {
  for (const goal of records.goals ?? []) await store.write("goals", goal.id, goal);
  for (const run of records.runs ?? []) await store.write("runs", run.id, run);
  for (const item of records.evidence ?? []) await store.write("evidence", item.id, item);
  for (const effect of records.effects ?? []) await store.write("effects", effect.id, effect);
  for (const usage of records.memoryUsage ?? []) await store.write("memory-usage", usage.id, usage);
}

const delivered = {
  goals: [goalFixture()],
  runs: [runFixture()],
  evidence: [evidenceFixture(), reviewFixture()],
  effects: [
    effectFixture(),
    effectFixture({ id: "goal_1-pr", kind: "pr", prNumber: 42 }),
    effectFixture({ id: "goal_1-merge", kind: "merge", prNumber: 42, sha: merged, branch: undefined }),
  ],
};

describe("the delivery dossier", () => {
  it.each([undefined, "another-spec"])("keeps a run with spec hash %s from proving the current requirement", async specHash => {
    await seed({ ...delivered, runs: [runFixture({ specHash })] });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.acceptance.every(criterion => criterion.status === "not_run")).toBe(true);
    expect(report.overall.status).not.toBe("merged");
    expect(report.overall.blockingGates).toContain("verification");
  });
  it.each(["missing-id", "failed-extra-check", "default-required-check"] as const)("blocks completed delivery for %s in the active evidence set", async scenario => {
    await seed({
      ...delivered,
      runs: [runFixture({ verificationEvidenceIds: ["ev_c1", "ev_review", "extra"] })],
      evidence: [
        ...delivered.evidence,
        ...(scenario !== "missing-id" ? [evidenceFixture({
          id: "extra", criterionId: "extra", status: "failed",
          required: scenario === "default-required-check" ? undefined : true,
        })] : []),
      ],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.overall.status).not.toBe("merged");
    expect(report.overall.blockingGates).toContain("verification");
    expect(report.gates.find(gate => gate.id === "verification")?.status).not.toBe("passed");
  });

  it.each(["spec", "active-ids", "failed-evidence", "deleted-evidence", "invalid-timestamps"] as const)("invalidates cached memory success after %s changes on the same HEAD", async scenario => {
    const currentRun = runFixture({
      memoryTrace: { schemaVersion: 1, entries: [{ memoryId: "mem_1", scope: "project", version: 2 }] },
    });
    await seed({
      ...delivered, runs: [currentRun],
      memoryUsage: [{
        schemaVersion: 1, id: "usage1", runId: currentRun.id, goalId: "goal_1", workspaceId: scope,
        memoryId: "mem_1", memoryScope: "project", memoryVersion: 2, goalSpecHash: "spec-hash-1",
        selectedAt: at, outcome: "passed", outcomeHeadSha: head,
        outcomeEvidenceIds: ["ev_c1", "ev_review"], evaluatedAt: at, attribution: "co-occurrence",
      }],
    });
    expect((await buildDeliveryReport(store, scope, "goal_1")).memory.status).toBe("passed");
    if (scenario === "spec") await store.write("goals", "goal_1", goalFixture({ specHash: "changed" }));
    if (scenario === "active-ids") await store.write("runs", currentRun.id, { ...currentRun, verificationEvidenceIds: [] });
    if (scenario === "failed-evidence") await store.write("evidence", "ev_c1", evidenceFixture({ status: "failed" }));
    if (scenario === "deleted-evidence") await store.delete("evidence", "ev_c1");
    if (scenario === "invalid-timestamps") {
      const usage = await store.read<DeliveryMemoryUsage>("memory-usage", "usage1");
      await store.write("memory-usage", "usage1", { ...usage, selectedAt: "garbage", evaluatedAt: "garbage" });
    }
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.memory.status).toBe("not_run");
    expect(report.memory.entries[0].outcome).toBe("not_run");
  });

  it("reports the requirement, the latest run and the recorded delivery", async () => {
    await seed(delivered);
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(DeliveryReportSchema.safeParse(report).success).toBe(true);
    expect(report.requirement).toEqual({ revision: 3, hash: "spec-hash-1", title: "Export the ledger" });
    expect(report.run).toMatchObject({ id: "run_1", attempt: 1, headSha: head });
    expect(report.headSha).toBe(head);
    expect(report.acceptance.map((criterion) => criterion.status)).toEqual(["passed", "passed"]);
    expect(report.review.status).toBe("passed");
    expect(report.delivery.push.status).toBe("confirmed");
    expect(report.delivery.pullRequest.status).toBe("confirmed");
    expect(report.delivery.merge.status).toBe("confirmed");
    expect(report.overall.status).toBe("merged");
    expect(report.overall.blockingGates).toEqual([]);
  });

  it("never reports a merge as a deployment", async () => {
    await seed(delivered);
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.delivery.merge.status).toBe("confirmed");
    expect(report.deployment).toEqual({ status: "not_run", reason: DEPLOYMENT_UNSUPPORTED_REASON });
    expect(report.operation).toEqual({ status: "not_run", reason: OPERATION_UNSUPPORTED_REASON });
  });

  it("keeps evidence of an older commit out of the readiness of the current HEAD", async () => {
    await seed({
      ...delivered,
      evidence: [evidenceFixture({ observedSha: oldHead }), reviewFixture({ observedSha: oldHead })],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.acceptance.every((criterion) => criterion.status === "not_run")).toBe(true);
    expect(report.acceptance[0].reason).toContain(oldHead);
    expect(report.review.status).toBe("not_run");
    expect(report.review.entries.every((entry) => entry.counted === false)).toBe(true);
    expect(report.gates.find((gate) => gate.id === "acceptance")?.status).toBe("not_run");
    expect(report.overall.status).not.toBe("merged");
  });

  it("keeps evidence of another run out of the readiness", async () => {
    await seed({
      ...delivered,
      evidence: [evidenceFixture({ runId: "run_other" }), reviewFixture({ runId: "run_other" })],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.acceptance.every((criterion) => criterion.status === "not_run")).toBe(true);
    expect(report.review.status).toBe("not_run");
    expect(report.overall.status).not.toBe("merged");
  });

  it("ignores a run of another project and reports the owned run", async () => {
    await seed({
      ...delivered,
      runs: [runFixture(), runFixture({ id: "run_foreign", attempt: 5, ownerWorkspaceId: otherScope, headSha: oldHead })],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.run?.id).toBe("run_1");
    expect(report.headSha).toBe(head);
  });

  it("reports a goal of another project as not found", async () => {
    await seed({ goals: [goalFixture({ workspaceId: otherScope })] });
    await expect(buildDeliveryReport(store, scope, "goal_1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("treats an empty verification evidence list as missing evidence", async () => {
    await seed({ ...delivered, runs: [runFixture({ verificationEvidenceIds: [] })] });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.acceptance.every((criterion) => criterion.status === "not_run")).toBe(true);
    expect(report.review.status).toBe("not_run");
    expect(report.gates.find((gate) => gate.id === "acceptance")?.status).toBe("not_run");
    expect(report.overall.blockingGates).toContain("acceptance");
  });

  it("reports a required criterion without evidence as not_run", async () => {
    const goal = goalFixture();
    const spec = goal.spec!;
    await seed({
      ...delivered,
      goals: [{
        ...goal,
        spec: {
          ...spec,
          acceptanceCriteria: [...spec.acceptanceCriteria, { id: "c3", description: "the docs are updated", kind: "real_use", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }],
        },
      }],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    const missing = report.acceptance.find((criterion) => criterion.criterionId === "c3");
    expect(missing?.status).toBe("not_run");
    expect(missing?.reason).toMatch(/no active evidence/i);
    expect(report.overall.status).not.toBe("merged");
  });

  it("does not let duplicate evidence imply readiness", async () => {
    await seed({
      ...delivered,
      runs: [runFixture({ verificationEvidenceIds: ["ev_c1", "ev_c1_copy", "ev_review"] })],
      evidence: [evidenceFixture(), evidenceFixture({ id: "ev_c1_copy" }), reviewFixture()],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    const first = report.acceptance.find((criterion) => criterion.criterionId === "c1");
    expect(first?.status).toBe("not_run");
    expect(first?.reason).toMatch(/duplicate/i);
    expect(report.overall.status).not.toBe("merged");
  });

  it("reports a goal without a run or a specification without inventing readiness", async () => {
    await seed({ goals: [goalFixture({ spec: undefined, specRevision: undefined, specHash: undefined, mergedSha: undefined, mergedAt: undefined, status: "draft" })] });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.run).toBeNull();
    expect(report.headSha).toBeNull();
    expect(report.requirement).toEqual({ revision: null, hash: null, title: null });
    expect(report.acceptance).toEqual([]);
    expect(report.review.status).toBe("not_run");
    expect(report.overall.status).toBe("not_started");
    expect(report.overall.blockingGates).toEqual(expect.arrayContaining(["run-head", "acceptance"]));
  });

  it("reports a confirmed push and pull request without a HEAD as unknown", async () => {
    await seed({ ...delivered, runs: [runFixture({ headSha: undefined })] });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.headSha).toBeNull();
    expect(report.delivery.push.status).toBe("unknown");
    expect(report.delivery.pullRequest.status).toBe("unknown");
    expect(report.delivery.merge.status).toBe("unknown");
    expect(report.overall.status).toBe("not_started");
  });

  it("does not report an old merge as the delivery of the current HEAD", async () => {
    await seed({
      ...delivered,
      goals: [goalFixture({ mergedSha: oldHead, mergedAt: at })],
      effects: [
        effectFixture({ sha: oldHead }),
        effectFixture({ id: "goal_1-pr", kind: "pr", prNumber: 41, sha: oldHead }),
        effectFixture({ id: "goal_1-merge", kind: "merge", prNumber: 41, sha: oldHead, branch: undefined }),
      ],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.delivery.push.status).toBe("unknown");
    expect(report.delivery.pullRequest.status).toBe("unknown");
    expect(report.delivery.merge.status).toBe("unknown");
    expect(report.overall.status).not.toBe("merged");
  });

  it("does not report a merge that the goal does not record", async () => {
    await seed({ ...delivered, goals: [goalFixture({ mergedSha: undefined, mergedAt: undefined })] });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.delivery.merge.status).toBe("unknown");
    expect(report.overall.status).not.toBe("merged");
  });

  it("does not report a merge of another pull request as the delivery of the current HEAD", async () => {
    await seed({
      ...delivered,
      effects: [
        effectFixture(),
        effectFixture({ id: "goal_1-pr", kind: "pr", prNumber: 42 }),
        effectFixture({ id: "goal_1-merge", kind: "merge", prNumber: 7, sha: merged, branch: undefined }),
      ],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.delivery.merge.status).toBe("unknown");
    expect(report.overall.status).not.toBe("merged");
  });

  it("ignores an effect whose recorded kind does not match the step", async () => {
    await seed({
      ...delivered,
      effects: [effectFixture({ kind: "pr", prNumber: 42 })],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.delivery.push.status).toBe("not_run");
    expect(report.delivery.pullRequest.status).toBe("confirmed");
  });

  it("reads the state without writing to it", async () => {
    await seed(delivered);
    const before = await readdir(root);
    await buildDeliveryReport(store, scope, "goal_1");
    expect((await readdir(root)).sort()).toEqual(before.sort());
  });

  it("reports the memory usage of the run as a co-occurrence with its outcome", async () => {
    await seed({
      ...delivered,
      runs: [runFixture({ memoryTrace: { schemaVersion: 1, entries: [{ memoryId: "mem_1", scope: "project", version: 2 }] } })],
      memoryUsage: [{
        schemaVersion: 1,
        id: "memory_usage_1",
        runId: "run_1",
        goalId: "goal_1",
        workspaceId: scope,
        memoryId: "mem_1",
        memoryScope: "project",
        memoryVersion: 2,
        goalSpecHash: "spec-hash-1",
        selectedAt: at,
        outcome: "passed",
        outcomeHeadSha: head,
        outcomeEvidenceIds: ["ev_c1", "ev_review"],
        evaluatedAt: at,
        outcomeReason: "every required criterion of this head passed",
        attribution: "co-occurrence",
      }],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.memory.status).toBe("passed");
    expect(report.memory.attribution).toBe("co-occurrence");
    expect(report.memory.entries).toHaveLength(1);
    expect(report.memory.entries[0]).toMatchObject({
      memoryId: "mem_1",
      memoryScope: "project",
      memoryVersion: 2,
      selected: true,
      outcome: "passed",
      outcomeHeadSha: head,
      outcomeEvidenceIds: ["ev_c1", "ev_review"],
      attribution: "co-occurrence",
    });
  });

  it("reports a memory outcome of another commit as not_run", async () => {
    await seed({
      ...delivered,
      runs: [runFixture({ memoryTrace: { schemaVersion: 1, entries: [{ memoryId: "mem_1", scope: "project", version: 2 }] } })],
      memoryUsage: [{
        schemaVersion: 1,
        id: "memory_usage_1",
        runId: "run_1",
        goalId: "goal_1",
        workspaceId: scope,
        memoryId: "mem_1",
        memoryScope: "project",
        memoryVersion: 2,
        selectedAt: at,
        outcome: "passed",
        outcomeHeadSha: oldHead,
        outcomeEvidenceIds: ["ev_c1"],
        evaluatedAt: at,
        attribution: "co-occurrence",
      }],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.memory.entries[0].outcome).toBe("not_run");
    expect(report.memory.entries[0].reason).toContain(oldHead);
    expect(report.memory.status).toBe("not_run");
  });

  it("reports a memory without an evaluated outcome as not_run", async () => {
    await seed({
      ...delivered,
      runs: [runFixture({ memoryTrace: { schemaVersion: 1, entries: [{ memoryId: "mem_1", scope: "project", version: 2 }] } })],
      memoryUsage: [{
        schemaVersion: 1,
        id: "memory_usage_1",
        runId: "run_1",
        goalId: "goal_1",
        workspaceId: scope,
        memoryId: "mem_1",
        memoryScope: "project",
        memoryVersion: 2,
        selectedAt: at,
        attribution: "co-occurrence",
      }],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.memory.entries[0].outcome).toBe("not_run");
    expect(report.memory.entries[0].outcomeHeadSha).toBeNull();
  });

  it("keeps the memory usage of another project out of the dossier", async () => {
    await seed({
      ...delivered,
      runs: [runFixture({ memoryTrace: { schemaVersion: 1, entries: [{ memoryId: "mem_1", scope: "project", version: 2 }] } })],
      memoryUsage: [{
        schemaVersion: 1,
        id: "memory_usage_1",
        runId: "run_1",
        goalId: "goal_1",
        workspaceId: otherScope,
        memoryId: "mem_1",
        memoryScope: "project",
        memoryVersion: 2,
        selectedAt: at,
        outcome: "passed",
        outcomeHeadSha: head,
        evaluatedAt: at,
        attribution: "co-occurrence",
      }],
    });
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.memory.entries[0].outcome).toBe("not_run");
    expect(report.memory.entries[0].reason).toMatch(/no memory usage record/i);
  });

  it("reports a run without memory usage as not_run", async () => {
    await seed(delivered);
    const report = await buildDeliveryReport(store, scope, "goal_1");
    expect(report.memory.status).toBe("not_run");
    expect(report.memory.entries).toEqual([]);
  });
});
