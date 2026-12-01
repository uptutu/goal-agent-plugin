export type GoalStatusTone = "neutral" | "accent" | "success" | "warning" | "danger";

export type GoalStatusMeta = {
  label: string;
  tone: GoalStatusTone;
  stage: number;
};

const statusMeta: Record<string, GoalStatusMeta> = {
  draft: { label: "Draft", tone: "neutral", stage: 0 },
  clarifying: { label: "Clarifying", tone: "accent", stage: 0 },
  "awaiting-confirmation": { label: "Needs confirmation", tone: "warning", stage: 1 },
  "pending-approval": { label: "Needs confirmation", tone: "warning", stage: 1 },
  approved: { label: "Approved", tone: "success", stage: 1 },
  planning: { label: "Planning", tone: "accent", stage: 1 },
  ready: { label: "Ready", tone: "accent", stage: 1 },
  running: { label: "Running", tone: "accent", stage: 2 },
  verifying: { label: "Verifying", tone: "accent", stage: 3 },
  reviewing: { label: "Reviewing", tone: "accent", stage: 4 },
  "pr-open": { label: "PR open", tone: "accent", stage: 5 },
  merging: { label: "Merging", tone: "accent", stage: 5 },
  merged: { label: "Merged", tone: "success", stage: 6 },
  "rsi-cooldown": { label: "RSI cooldown", tone: "neutral", stage: 6 },
  rejected: { label: "Rejected", tone: "neutral", stage: 6 },
  blocked: { label: "Blocked", tone: "danger", stage: 0 },
  failed: { label: "Failed", tone: "danger", stage: 0 },
  paused: { label: "Paused", tone: "warning", stage: 0 },
  canceled: { label: "Canceled", tone: "neutral", stage: 6 },
};

export const goalStages = ["Clarify", "Spec", "Execute", "Verify", "Review", "Merge"] as const;

export function getGoalStatusMeta(status: string): GoalStatusMeta {
  return statusMeta[status] ?? { label: status.replaceAll("-", " "), tone: "neutral", stage: 0 };
}

export function getGoalProgress(status: string): number {
  return getGoalStatusMeta(status).stage / goalStages.length;
}

export function canConfirm(goal: { status: string }): boolean {
  return goal.status === "awaiting-confirmation";
}

export function formatEvidenceStatus(status: string): string {
  if (status === "not_run") return "Not run";
  if (status === "passed") return "Passed";
  if (status === "failed") return "Failed";
  return status;
}

export function selectCurrentGoal<T extends { id: string; status: string; createdAt: string | null }>(goals: T[]): T | null {
  const active = goals.filter((goal) => ["running", "verifying", "reviewing", "pr-open", "merging"].includes(goal.status));
  const waiting = goals.filter((goal) => ["awaiting-confirmation", "blocked", "failed"].includes(goal.status));
  const pool = active.length > 0 ? active : waiting.length > 0 ? waiting : goals;
  return [...pool].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0] ?? null;
}

export function isWaitingForPerson(status: string): boolean {
  return ["awaiting-confirmation", "pending-approval", "blocked"].includes(status);
}
