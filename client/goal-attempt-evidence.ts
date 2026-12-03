import type { EvidenceRow, ExecutionRow } from "../shared/snapshot";

export type AttemptEvidenceGroup = {
  run: ExecutionRow;
  evidence: EvidenceRow[];
};

export function goalAttemptEvidence(
  goalId: string,
  executions: ExecutionRow[],
  evidence: EvidenceRow[],
): { current: AttemptEvidenceGroup | null; history: AttemptEvidenceGroup[]; unlinked: EvidenceRow[] } {
  const runs = executions
    .filter((run) => run.goalId === goalId)
    .sort((a, b) => b.attempt - a.attempt || b.startedAt.localeCompare(a.startedAt));
  const goalEvidence = evidence.filter((item) => item.goalId === goalId);
  const groups = runs.map((run) => ({
    run,
    evidence: goalEvidence.filter((item) => item.runId === run.id),
  }));
  const knownRunIds = new Set(runs.map((run) => run.id));

  return {
    current: groups[0] ?? null,
    history: groups.slice(1),
    unlinked: goalEvidence.filter((item) => !knownRunIds.has(item.runId)),
  };
}
