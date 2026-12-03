import type { AcceptanceCriterion, Effect, EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type {
  DeliveryCriterion,
  DeliveryEffect,
  DeliveryGate,
  DeliveryMemory,
  DeliveryMemoryEntry,
  DeliveryMemoryUsage,
  DeliveryReport,
  DeliveryReviewEntry,
  DeliveryStepStatus,
} from "../../shared/delivery-rpc";
import { DEPLOYMENT_UNSUPPORTED_REASON, OPERATION_UNSUPPORTED_REASON, DeliveryMemoryUsageSchema } from "../../shared/delivery-rpc";
import type { MemoryScope } from "../../shared/rsi-model";
import { DomainError } from "../errors";
import type { StateStore } from "../state/store";
import { assessVerification, type VerificationAssessment } from "../verification/assessment";

type StoredEffect = Effect & { workspaceId?: string };

type EffectSelection = { effect: StoredEffect | null; ambiguous: boolean };

const EVIDENCE_GATE_IDS = new Set(["run-head", "verification", "acceptance", "independent-review"]);

const MEMORY_USAGE_COLLECTION = "memory-usage";

const MAX_MEMORY_ENTRIES = 50;

const NOT_EVALUATED_GATES = [
  {
    id: "remote-head",
    reason: "The delivery gate compares the reviewed commit with the remote HEAD before merging. The dossier reads local records only and runs no git command.",
  },
  {
    id: "human-veto-window",
    reason: "The delivery gate waits for the human veto window to end before merging. The dossier reports the recorded deadline but does not evaluate the remaining time.",
  },
  {
    id: "risk-classification",
    reason: "The delivery gate classifies the changed paths for risk. The dossier has no diff and does not classify risk.",
  },
  {
    id: "ci-checks",
    reason: "The delivery gate waits for the required CI checks of the pull request. Their outcome is not part of the goal-agent state.",
  },
];

function evidenceKind(criterion: AcceptanceCriterion): EvidenceRecord["kind"] {
  if (criterion.kind === "independent_review") return "review";
  if (criterion.kind === "objective_gate") return "command";
  return criterion.kind;
}

function isNewerRun(candidate: WorkflowRun, current: WorkflowRun): boolean {
  if (candidate.attempt !== current.attempt) return candidate.attempt > current.attempt;
  const candidateStart = Date.parse(candidate.startedAt);
  const currentStart = Date.parse(current.startedAt);
  if (Number.isFinite(candidateStart) && Number.isFinite(currentStart) && candidateStart !== currentStart) {
    return candidateStart > currentStart;
  }
  return candidate.id > current.id;
}

async function requireOwnedGoal(store: StateStore, scope: string, goalId: string): Promise<GoalRecord> {
  const goal = await store.read<GoalRecord>("goals", goalId);
  if (!goal || goal.workspaceId !== scope) throw new DomainError("NOT_FOUND", `Goal not found: ${goalId}`);
  return goal;
}

function criteriaOf(goal: GoalRecord): AcceptanceCriterion[] {
  return goal.spec?.acceptanceCriteria ?? goal.acceptance ?? [];
}

function duplicateCriterionIds(criteria: AcceptanceCriterion[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const criterion of criteria) {
    if (seen.has(criterion.id)) duplicates.add(criterion.id);
    seen.add(criterion.id);
  }
  return duplicates;
}

function decideCriterion(input: {
  criterion: AcceptanceCriterion;
  head: string | null;
  run: WorkflowRun | null;
  goal: GoalRecord;
  active: EvidenceRecord[];
  duplicated: boolean;
}): DeliveryCriterion {
  const { criterion, head, run, goal, active, duplicated } = input;
  const base = {
    criterionId: criterion.id,
    description: criterion.description,
    kind: criterion.kind,
    required: criterion.required,
  };
  const missing = (reason: string): DeliveryCriterion => ({
    ...base,
    status: "not_run",
    evidenceId: null,
    evidenceStatus: null,
    observedSha: null,
    reason,
  });
  if (duplicated) {
    return missing("The confirmed requirement lists this criterion id more than once, so no single evidence record can answer it.");
  }
  if (!run) {
    return missing("No run is recorded for this goal in this project, so no acceptance evidence exists.");
  }
  if (!head) {
    return missing("The run records no HEAD commit, so no evidence can be attributed to a commit.");
  }
  if (goal.specHash && run.specHash !== goal.specHash) return missing("The run is not bound to the current specification.");
  const candidates = active.filter((item) =>
    item.goalId === goal.id && item.runId === run.id && item.criterionId === criterion.id && item.kind === evidenceKind(criterion));
  if (!candidates.length) {
    return missing(criterion.required
      ? "No active evidence for this required criterion is recorded for the current HEAD."
      : "No active evidence for this optional criterion is recorded for the current HEAD.");
  }
  if (candidates.length > 1) {
    const failing = candidates.find((item) => item.status === "failed");
    if (failing) {
      return {
        ...base,
        status: "failed",
        evidenceId: failing.id,
        evidenceStatus: failing.status,
        observedSha: failing.observedSha ?? null,
        reason: failing.reason ?? "Duplicate evidence records exist for this criterion and one of them failed.",
      };
    }
    return {
      ...base,
      status: "not_run",
      evidenceId: candidates[0].id,
      evidenceStatus: candidates[0].status,
      observedSha: candidates[0].observedSha ?? null,
      reason: "Duplicate evidence records exist for this criterion, so a single passing record cannot be trusted.",
    };
  }
  const item = candidates[0];
  if (item.observedSha !== head) {
    return {
      ...base,
      status: "not_run",
      evidenceId: item.id,
      evidenceStatus: item.status,
      observedSha: item.observedSha ?? null,
      reason: item.observedSha
        ? `The evidence was recorded against commit ${item.observedSha}, not the current HEAD ${head}.`
        : "The evidence records no observed commit, so it cannot be attributed to the current HEAD.",
    };
  }
  if (item.status === "passed") {
    return {
      ...base,
      status: "passed",
      evidenceId: item.id,
      evidenceStatus: "passed",
      observedSha: item.observedSha,
      reason: "The criterion passed on the current HEAD.",
    };
  }
  if (item.status === "failed") {
    return {
      ...base,
      status: "failed",
      evidenceId: item.id,
      evidenceStatus: "failed",
      observedSha: item.observedSha,
      reason: item.reason ?? "The verification reported a failure on the current HEAD.",
    };
  }
  return {
    ...base,
    status: "not_run",
    evidenceId: item.id,
    evidenceStatus: "not_run",
    observedSha: item.observedSha,
    reason: item.reason ?? "The verification was not run for the current HEAD.",
  };
}

function decideReview(input: {
  goal: GoalRecord;
  run: WorkflowRun | null;
  head: string | null;
  active: EvidenceRecord[];
}): {
  status: "passed" | "failed" | "not_run";
  evidenceId: string | null;
  observedSha: string | null;
  reason: string;
  entries: DeliveryReviewEntry[];
} {
  const { goal, run, head, active } = input;
  const reviews = active.filter((item) =>
    item.kind === "review" && item.goalId === goal.id && (!run || item.runId === run.id));
  const entries: DeliveryReviewEntry[] = reviews.map((item) => {
    const counted = Boolean(head) && item.observedSha === head && (!goal.specHash || run?.specHash === goal.specHash);
    return {
      evidenceId: item.id,
      criterionId: item.criterionId ?? null,
      status: item.status,
      observedSha: item.observedSha ?? null,
      counted,
      reason: counted
        ? "The review was recorded against the current HEAD."
        : item.observedSha
          ? `The review was recorded against commit ${item.observedSha}, not the current HEAD ${head}.`
          : "The review records no observed commit, so it cannot be attributed to the current HEAD.",
    };
  });
  const counted = entries.filter((entry) => entry.counted);
  const failed = counted.find((entry) => entry.status === "failed");
  const passed = counted.find((entry) => entry.status === "passed");
  if (failed) {
    return {
      status: "failed",
      evidenceId: failed.evidenceId,
      observedSha: failed.observedSha,
      reason: failed.reason ?? "An independent review of the current HEAD failed.",
      entries,
    };
  }
  if (passed) {
    return {
      status: "passed",
      evidenceId: passed.evidenceId,
      observedSha: passed.observedSha,
      reason: passed.reason ?? "An independent review of the current HEAD passed.",
      entries,
    };
  }
  return {
    status: "not_run",
    evidenceId: null,
    observedSha: null,
    reason: run
      ? "No independent review of the current HEAD is recorded."
      : "No run is recorded for this goal in this project, so no independent review exists.",
    entries,
  };
}

function selectEffect(effects: StoredEffect[], goalId: string, kind: Effect["kind"]): EffectSelection {
  const exact = effects.find((effect) => effect.id === `${goalId}-${kind}` && effect.kind === kind);
  if (exact) return { effect: exact, ambiguous: false };
  const matching = effects.filter((effect) => effect.kind === kind);
  if (matching.length === 1) return { effect: matching[0], ambiguous: false };
  if (matching.length > 1) return { effect: matching[0], ambiguous: true };
  return { effect: null, ambiguous: false };
}

function describeEffect(input: {
  kind: Effect["kind"];
  selected: EffectSelection;
  head: string | null;
}): DeliveryEffect {
  const { kind, selected, head } = input;
  const { effect, ambiguous } = selected;
  const label = kind === "pr" ? "pull request" : kind;
  if (!effect) {
    return {
      kind,
      status: "not_run",
      branch: null,
      prNumber: null,
      sha: null,
      matchesHead: null,
      reason: `No ${label} is recorded for this goal.`,
    };
  }
  const sha = effect.sha ?? null;
  const base = {
    kind,
    branch: effect.branch ?? null,
    prNumber: effect.prNumber ?? null,
    sha,
    matchesHead: sha && head ? sha === head : null,
  };
  if (ambiguous) {
    return {
      ...base,
      status: "unknown",
      reason: `More than one ${label} is recorded for this goal, so the delivery state is ambiguous.`,
    };
  }
  if (effect.status === "confirmed") {
    if (!head) {
      return {
        ...base,
        status: "unknown",
        reason: `The ${label} is recorded as confirmed, but the run records no HEAD commit, so it cannot be bound to the current delivery.`,
      };
    }
    if (sha !== head) {
      return {
        ...base,
        status: "unknown",
        reason: `The confirmed ${label} records commit ${sha ?? "none"}, not the current HEAD ${head}.`,
      };
    }
    return {
      ...base,
      status: "confirmed",
      reason: `The ${label} is recorded as confirmed for the reviewed commit.`,
    };
  }
  if (effect.status === "pending") {
    return { ...base, status: "pending", reason: `The ${label} is recorded as pending.` };
  }
  if (effect.status === "failed") {
    return { ...base, status: "failed", reason: `The ${label} is recorded as failed.` };
  }
  return { ...base, status: "unknown", reason: `The outcome of the ${label} is recorded as unknown.` };
}

function describeMerge(input: {
  goal: GoalRecord;
  selected: EffectSelection;
  pullRequest: DeliveryEffect;
  head: string | null;
}): DeliveryEffect {
  const { goal, selected, pullRequest, head } = input;
  const { effect, ambiguous } = selected;
  if (!effect) {
    return {
      kind: "merge",
      status: "not_run",
      branch: null,
      prNumber: null,
      sha: null,
      matchesHead: null,
      reason: "No merge is recorded for this goal.",
    };
  }
  const sha = effect.sha ?? null;
  const base = {
    kind: "merge" as const,
    branch: effect.branch ?? null,
    prNumber: effect.prNumber ?? null,
    sha,
    matchesHead: null,
  };
  if (ambiguous) {
    return {
      ...base,
      status: "unknown",
      reason: "More than one merge is recorded for this goal, so the delivery state is ambiguous.",
    };
  }
  if (effect.status === "confirmed") {
    if (!head) {
      return {
        ...base,
        status: "unknown",
        reason: "The merge is recorded as confirmed, but the run records no HEAD commit, so it cannot be bound to the current delivery.",
      };
    }
    if (!goal.mergedSha || !goal.mergedAt) {
      return {
        ...base,
        status: "unknown",
        reason: "The merge is recorded as confirmed, but the goal records no merged commit and merge time, so the merge cannot be bound to the current HEAD.",
      };
    }
    if (pullRequest.status !== "confirmed") {
      return {
        ...base,
        status: "unknown",
        reason: "The merge is recorded as confirmed, but no pull request that carries the current HEAD is confirmed, so the merge cannot be bound to the current HEAD.",
      };
    }
    if (!effect.prNumber || effect.prNumber !== pullRequest.prNumber) {
      return {
        ...base,
        status: "unknown",
        reason: "The merge is recorded as confirmed for a different pull request than the one that carries the current HEAD.",
      };
    }
    if (sha && sha !== goal.mergedSha) {
      return {
        ...base,
        status: "unknown",
        reason: "The merge effect records a different commit than the merged commit recorded on the goal.",
      };
    }
    return {
      ...base,
      status: "confirmed",
      reason: `The merge of the pull request that carries the current HEAD is recorded as confirmed${goal.mergedAt ? ` at ${goal.mergedAt}` : ""}. A merge is a source change, not a deployment.`,
    };
  }
  if (effect.status === "pending") {
    return { ...base, status: "pending", reason: "The merge is recorded as pending." };
  }
  if (effect.status === "failed") {
    return { ...base, status: "failed", reason: "The merge is recorded as failed." };
  }
  return { ...base, status: "unknown", reason: "The outcome of the merge is recorded as unknown." };
}

function memoryKey(scope: MemoryScope, memoryId: string, version: number): string {
  return `${scope}|${memoryId}@${version}`;
}

async function buildMemorySection(input: {
  store: StateStore;
  workspaceId: string;
  goal: GoalRecord;
  run: WorkflowRun | null;
  head: string | null;
  assessment: VerificationAssessment;
}): Promise<DeliveryMemory> {
  const { store, workspaceId, goal, run, head, assessment } = input;
  if (!run) {
    return {
      status: "not_run",
      attribution: "co-occurrence",
      entries: [],
      reason: "No run is recorded for this goal in this project, so no memory usage is recorded.",
    };
  }
  const usages = (await store.list<DeliveryMemoryUsage>(MEMORY_USAGE_COLLECTION)).flatMap(raw => {
    const parsed = DeliveryMemoryUsageSchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  }).filter(usage => usage.runId === run.id && usage.goalId === goal.id && usage.workspaceId === workspaceId);
  const trace = run.memoryTrace?.entries ?? [];
  const known = new Map<string, { memoryId: string; memoryScope: MemoryScope; memoryVersion: number; selected: boolean }>();
  for (const entry of trace) {
    known.set(memoryKey(entry.scope, entry.memoryId, entry.version), {
      memoryId: entry.memoryId,
      memoryScope: entry.scope,
      memoryVersion: entry.version,
      selected: true,
    });
  }
  for (const usage of usages) {
    const key = memoryKey(usage.memoryScope, usage.memoryId, usage.memoryVersion);
    if (!known.has(key)) {
      known.set(key, {
        memoryId: usage.memoryId,
        memoryScope: usage.memoryScope,
        memoryVersion: usage.memoryVersion,
        selected: false,
      });
    }
  }
  const entries: DeliveryMemoryEntry[] = [...known.values()].slice(-MAX_MEMORY_ENTRIES).map((entry) => {
    const usage = usages.find((candidate) =>
      memoryKey(candidate.memoryScope, candidate.memoryId, candidate.memoryVersion)
      === memoryKey(entry.memoryScope, entry.memoryId, entry.memoryVersion));
    const base = {
      memoryId: entry.memoryId,
      memoryScope: entry.memoryScope,
      memoryVersion: entry.memoryVersion,
      selected: entry.selected,
      attribution: "co-occurrence" as const,
    };
    if (!usage) {
      return {
        ...base,
        outcome: "not_run" as const,
        outcomeHeadSha: null,
        outcomeEvidenceIds: [],
        evaluatedAt: null,
        reason: "No memory usage record is recorded for this memory version.",
      };
    }
    if (!usage.outcome) {
      return {
        ...base,
        outcome: "not_run" as const,
        outcomeHeadSha: usage.outcomeHeadSha ?? null,
        outcomeEvidenceIds: usage.outcomeEvidenceIds ?? [],
        evaluatedAt: usage.evaluatedAt ?? null,
        reason: usage.outcomeReason ?? "The memory usage record carries no evaluated outcome.",
      };
    }
    if (!head) {
      return {
        ...base,
        outcome: "not_run" as const,
        outcomeHeadSha: usage.outcomeHeadSha ?? null,
        outcomeEvidenceIds: usage.outcomeEvidenceIds ?? [],
        evaluatedAt: usage.evaluatedAt ?? null,
        reason: "The run records no HEAD commit, so the recorded outcome cannot be attributed to the current delivery.",
      };
    }
    if (usage.outcomeHeadSha !== head) {
      return {
        ...base,
        outcome: "not_run" as const,
        outcomeHeadSha: usage.outcomeHeadSha ?? null,
        outcomeEvidenceIds: usage.outcomeEvidenceIds ?? [],
        evaluatedAt: usage.evaluatedAt ?? null,
        reason: `The recorded outcome was observed on commit ${usage.outcomeHeadSha ?? "none"}, not the current HEAD ${head}.`,
      };
    }
    const recordedIds = new Set(usage.outcomeEvidenceIds ?? []);
    const currentIds = new Set(run.verificationEvidenceIds ?? []);
    if (usage.goalSpecHash !== goal.specHash || !usage.evaluatedAt || !entry.selected
      || recordedIds.size !== currentIds.size || [...currentIds].some(id => !recordedIds.has(id))
      || assessment.outcome !== usage.outcome) {
      return {
        ...base, outcome: "not_run" as const, outcomeHeadSha: usage.outcomeHeadSha,
        outcomeEvidenceIds: usage.outcomeEvidenceIds ?? [], evaluatedAt: usage.evaluatedAt ?? null,
        reason: "The recorded outcome no longer matches the current specification, injection trace, or verification evidence.",
      };
    }
    return {
      ...base,
      outcome: usage.outcome,
      outcomeHeadSha: usage.outcomeHeadSha,
      outcomeEvidenceIds: usage.outcomeEvidenceIds ?? [],
      evaluatedAt: usage.evaluatedAt ?? null,
      reason: usage.outcomeReason ?? "The memory usage record reports the outcome of this run.",
    };
  });
  if (!entries.length) {
    return {
      status: "not_run",
      attribution: "co-occurrence",
      entries,
      reason: "The run recorded no memory usage.",
    };
  }
  const status = entries.some((entry) => entry.outcome === "failed")
    ? "failed"
    : entries.some((entry) => entry.outcome === "not_run")
      ? "not_run"
      : "passed";
  return {
    status,
    attribution: "co-occurrence",
    entries,
    reason: "The recorded memory outcomes are a co-occurrence with this run; they do not prove that a memory caused the result.",
  };
}

export async function buildDeliveryReport(store: StateStore, workspaceId: string, goalId: string): Promise<DeliveryReport> {
  const goal = await requireOwnedGoal(store, workspaceId, goalId);
  const criteria = criteriaOf(goal);
  const duplicates = duplicateCriterionIds(criteria);

  const runs = await store.list<WorkflowRun>("runs");
  const ownedRuns = runs.filter((run) => run.goalId === goal.id && run.ownerWorkspaceId === workspaceId);
  const run = ownedRuns.reduce<WorkflowRun | null>((latest, candidate) =>
    !latest || isNewerRun(candidate, latest) ? candidate : latest, null);
  const head = run?.headSha ?? null;

  const activeIds = new Set(run?.verificationEvidenceIds ?? []);
  const evidence = await store.list<EvidenceRecord>("evidence");
  const active = evidence.filter((item) => activeIds.has(item.id));
  const assessment = run ? assessVerification(goal, run, evidence)
    : { outcome: "not_run" as const, reason: "No run is recorded.", evidenceIds: [] };

  const acceptance = criteria.map((criterion) => decideCriterion({
    criterion,
    head,
    run,
    goal,
    active,
    duplicated: duplicates.has(criterion.id),
  }));

  const review = decideReview({ goal, run, head, active });

  const effects = (await store.list<StoredEffect>("effects")).filter((effect) =>
    effect.goalId === goal.id && (effect.workspaceId === undefined || effect.workspaceId === workspaceId));
  const push = describeEffect({ kind: "push", selected: selectEffect(effects, goal.id, "push"), head });
  const pullRequest = describeEffect({ kind: "pr", selected: selectEffect(effects, goal.id, "pr"), head });
  const merge = describeMerge({ goal, selected: selectEffect(effects, goal.id, "merge"), pullRequest, head });
  const memory = await buildMemorySection({ store, workspaceId, goal, run, head, assessment });

  const required = acceptance.filter((criterion) => criterion.required);
  const acceptanceStatus: DeliveryStepStatus = !required.length
    ? "not_run"
    : required.some((criterion) => criterion.status === "failed")
      ? "failed"
      : required.some((criterion) => criterion.status === "not_run")
        ? "not_run"
        : "passed";
  const acceptanceReason = !required.length
    ? "The goal has no confirmed acceptance criteria."
    : acceptanceStatus === "passed"
      ? "Every required criterion has active evidence that passed on the current HEAD."
      : acceptanceStatus === "failed"
        ? `A required criterion did not pass: ${required.filter((criterion) => criterion.status === "failed").map((criterion) => criterion.criterionId).join(", ")}.`
        : `A required criterion has no active evidence: ${required.filter((criterion) => criterion.status === "not_run").map((criterion) => criterion.criterionId).join(", ")}.`;

  const gates: DeliveryGate[] = [
    {
      id: "run-head",
      status: run && head ? "passed" : "not_run",
      reason: run && head
        ? `The latest run ${run.id} (attempt ${run.attempt}) records HEAD ${head}.`
        : run
          ? `The latest run ${run.id} (attempt ${run.attempt}) records no HEAD commit.`
          : "No run is recorded for this goal in this project.",
    },
    { id: "verification", status: assessment.outcome, reason: assessment.reason },
    { id: "acceptance", status: acceptanceStatus, reason: acceptanceReason },
    {
      id: "independent-review",
      status: review.status === "passed" ? "passed" : review.status === "failed" ? "failed" : "not_run",
      reason: review.reason,
    },
    {
      id: "push",
      status: push.status === "confirmed" ? "passed" : push.status === "failed" ? "failed" : push.status === "not_run" ? "not_run" : "unknown",
      reason: push.reason,
    },
    {
      id: "pull-request",
      status: pullRequest.status === "confirmed" ? "passed" : pullRequest.status === "failed" ? "failed" : pullRequest.status === "not_run" ? "not_run" : "unknown",
      reason: pullRequest.reason,
    },
    {
      id: "merge",
      status: merge.status === "confirmed" ? "passed" : merge.status === "failed" ? "failed" : merge.status === "not_run" ? "not_run" : "unknown",
      reason: merge.reason,
    },
  ];

  const gateOf = (id: string) => gates.find((gate) => gate.id === id);
  const mergeGate = gateOf("merge");
  const pullRequestGate = gateOf("pull-request");
  const runHeadGate = gateOf("run-head");
  const acceptanceGate = gateOf("acceptance");
  const reviewGate = gateOf("independent-review");
  const evidenceComplete = runHeadGate?.status === "passed"
    && assessment.outcome === "passed"
    && acceptanceGate?.status === "passed"
    && reviewGate?.status === "passed";
  const overallStatus = mergeGate?.status === "passed" && evidenceComplete
    ? "merged"
    : pullRequestGate?.status === "passed" && evidenceComplete
      ? "pr_open"
      : runHeadGate?.status === "passed"
        ? "in_progress"
        : "not_started";
  const overallReason = overallStatus === "merged"
    ? "The merge of the reviewed commit is recorded as confirmed."
    : overallStatus === "pr_open"
      ? "A pull request for the reviewed commit is recorded; the merge is not recorded."
      : overallStatus === "in_progress"
        ? mergeGate?.status === "unknown"
          ? "The run records a HEAD commit, but the recorded merge cannot be bound to the current HEAD."
          : "The run records a HEAD commit, but the delivery is not complete."
        : "No run with a recorded HEAD commit exists for this goal.";
  const blockingGates = gates
    .filter((gate) => gate.status === "failed" || gate.status === "unknown" || (gate.status === "not_run" && EVIDENCE_GATE_IDS.has(gate.id)))
    .map((gate) => gate.id);

  return {
    goalId: goal.id,
    scope: workspaceId,
    goalStatus: goal.status,
    requirement: {
      revision: goal.spec ? goal.specRevision ?? null : null,
      hash: goal.spec ? goal.specHash ?? null : null,
      title: goal.spec?.title ?? null,
    },
    run: run
      ? {
        id: run.id,
        attempt: run.attempt,
        status: run.status,
        startedAt: run.startedAt ?? null,
        finishedAt: run.finishedAt ?? null,
        baseSha: run.baseSha ?? null,
        headSha: run.headSha ?? null,
        specHash: run.specHash ?? null,
      }
      : null,
    headSha: head,
    acceptance,
    review,
    delivery: { push, pullRequest, merge },
    deployment: { status: "not_run", reason: DEPLOYMENT_UNSUPPORTED_REASON },
    operation: { status: "not_run", reason: OPERATION_UNSUPPORTED_REASON },
    memory,
    gates,
    notEvaluatedGates: NOT_EVALUATED_GATES,
    overall: { status: overallStatus, reason: overallReason, blockingGates },
  };
}
