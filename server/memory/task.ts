import type { GoalRecord } from "../../shared/model";

export function memoryTaskSignals(goal: GoalRecord): {
  taskType: string; paths: string[]; keywords: string[];
} {
  const spec = goal.spec;
  const text = [goal.rawInput, spec?.title, spec?.problem, spec?.desiredOutcome,
    ...(spec?.acceptanceCriteria.map(criterion => criterion.description) ?? [])]
    .filter(Boolean).join(" ").slice(0, 16_000);
  const keywords = [...new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}_][\p{L}\p{N}_.+-]{1,63}/gu) ?? []),
  )].slice(0, 64);
  const paths = [...new Set([
    ...(spec?.allowedPaths ?? []),
    ...goal.boundaries.allowPaths,
    ...(spec?.acceptanceCriteria.flatMap(criterion => criterion.appliesToPaths) ?? []),
  ].filter(path => path.trim().length > 0))].slice(0, 64);
  return { taskType: goal.kind, paths, keywords };
}
