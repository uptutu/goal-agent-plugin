import { en } from "./locales/console";
import type { Translate } from "./messages";
import { goalBucket } from "../shared/goal-organization";

export { isWaitingForPerson } from "../shared/sidebar";

export type GoalStatusTone = "neutral" | "accent" | "success" | "warning" | "danger";

export type GoalStatusMeta = {
  label: string;
  tone: GoalStatusTone;
  stage: number;
};

type StatusLabel = keyof typeof en.status;

const statusMeta: Record<string, Omit<GoalStatusMeta, "label"> & { label: StatusLabel }> = {
  draft: { label: "draft", tone: "neutral", stage: 0 },
  clarifying: { label: "clarifying", tone: "accent", stage: 0 },
  "awaiting-confirmation": { label: "needsConfirmation", tone: "warning", stage: 1 },
  "pending-approval": { label: "needsConfirmation", tone: "warning", stage: 1 },
  approved: { label: "approved", tone: "success", stage: 1 },
  planning: { label: "planning", tone: "accent", stage: 1 },
  ready: { label: "ready", tone: "accent", stage: 1 },
  running: { label: "running", tone: "accent", stage: 2 },
  verifying: { label: "verifying", tone: "accent", stage: 3 },
  reviewing: { label: "reviewing", tone: "accent", stage: 4 },
  "pr-open": { label: "prOpen", tone: "accent", stage: 5 },
  merging: { label: "merging", tone: "accent", stage: 5 },
  merged: { label: "merged", tone: "success", stage: 6 },
  "rsi-cooldown": { label: "rsiCooldown", tone: "neutral", stage: 6 },
  rejected: { label: "rejected", tone: "neutral", stage: 6 },
  blocked: { label: "blocked", tone: "danger", stage: 0 },
  failed: { label: "failed", tone: "danger", stage: 0 },
  "verification-failed": { label: "verificationFailed", tone: "neutral", stage: 0 },
  "review-failed": { label: "reviewFailed", tone: "neutral", stage: 0 },
  paused: { label: "paused", tone: "warning", stage: 0 },
  canceled: { label: "canceled", tone: "neutral", stage: 6 },
};

export const goalStages = ["clarify", "spec", "execute", "verify", "review", "merge"] as const;

export function getGoalStatusMeta(status: string, t?: Translate): GoalStatusMeta {
  if (!Object.hasOwn(statusMeta, status)) return { label: t ? t("goals.statusUnknown") : "Unknown status", tone: "neutral", stage: 0 };
  const meta = statusMeta[status];
  return { ...meta, label: t ? t(`status.${meta.label}`) : en.status[meta.label] };
}

export function goalStatusLabel(status: string, t: Translate): string {
  return getGoalStatusMeta(status, t).label;
}

export function executionStepLabel(step: string, t: Translate): string {
  return Object.hasOwn(en.executionStep, step) ? t(`executionStep.${step as keyof typeof en.executionStep}`) : t("goals.executionStageUnknown");
}

export function getGoalProgress(status: string): number {
  if (["paused", "canceled", "failed", "blocked", "verification-failed", "review-failed"].includes(status)) return 0;
  return getGoalStatusMeta(status).stage / goalStages.length;
}

export function cancellationDisplayState(status: string, latestRun: { finishedAt: string | null } | null): "stopping" | "stopped" | null {
  if (status !== "canceled") return null;
  return latestRun && !latestRun.finishedAt ? "stopping" : "stopped";
}

export function canConfirm(goal: { status: string }): boolean {
  return goal.status === "awaiting-confirmation";
}

export function formatEvidenceStatus(status: string, t?: Translate): string {
  if (status !== "not_run" && status !== "passed" && status !== "failed") return status;
  const key = status === "not_run" ? "notRun" : status;
  return t ? t(`status.${key}`) : en.status[key];
}

export function selectCurrentGoal<T extends { id: string; status: string; createdAt: string | null; archivedAt?: string | null; deletedAt?: string | null }>(goals: T[]): T | null {
  const current = goals.filter((goal) => goalBucket(goal) === "current");
  const active = current.filter((goal) => ["running", "verifying", "reviewing", "pr-open", "merging"].includes(goal.status));
  const waiting = current.filter((goal) => ["awaiting-confirmation", "blocked", "failed"].includes(goal.status));
  const pool = active.length > 0 ? active : waiting.length > 0 ? waiting : current;
  return [...pool].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0] ?? null;
}
