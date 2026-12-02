import type { ProjectConfig } from "../../shared/project";
import type { RsiTrigger } from "../../shared/rsi-model";
import { localDateKey } from "../learning/nightly";
import type { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import type { MaintenanceRunner } from "../memory/maintenance";

export type RsiSchedule = { lastWeekly?: string; lastMonthly?: string; lastDeepReviewAt?: string; lastSecurityScan?: string };

export function chooseRsiTrigger({ securityDue, deepDue, schedule, timezone = "UTC" }: {
  securityDue: boolean;
  deepDue: boolean;
  schedule: RsiSchedule;
  timezone?: string;
}): RsiTrigger {
  if (!deepDue) return securityDue ? "daily-security" : "incremental";
  if (!securityDue || !schedule.lastDeepReviewAt) return "weekly";
  if (!schedule.lastSecurityScan) return "daily-security";
  const lastDeepDate = localDateKey(schedule.lastDeepReviewAt, timezone);
  return lastDeepDate <= schedule.lastSecurityScan ? "weekly" : "daily-security";
}

export async function recordRsiSchedule(store: StateStore, workspaceId: string, update: Partial<RsiSchedule>): Promise<void> {
  if (!Object.keys(update).length) return;
  const key = workspaceStateKey(workspaceId);
  let saved = false;
  while (!saved) {
    const current = await store.read<RsiSchedule>("rsi-schedule", key);
    saved = await store.compareAndSwap<RsiSchedule>("rsi-schedule", key, stored => JSON.stringify(stored) === JSON.stringify(current), { ...current, ...update });
  }
}

function weekKey(instant: string, timezone: string): string {
  const [year, month, day] = localDateKey(instant, timezone).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export class RsiMaintenanceScheduler {
  constructor(private options: { store: StateStore; runner: MaintenanceRunner; now?: () => string; weeklyMaintenanceDay?: number; monthlyMaintenanceDay?: number }) {}

  async tick(workspace: ProjectConfig, now: string): Promise<void> {
    const date = localDateKey(now, workspace.timezone);
    const weekday = new Date(`${date}T12:00:00.000Z`).getUTCDay();
    const weeklyDay = this.options.weeklyMaintenanceDay ?? 0;
    const monthlyDay = this.options.monthlyMaintenanceDay ?? 1;
    // `rsi-schedule` filename keys are always `workspaceStateKey(workspace.scope)`: Workspace
    // IDs are opaque and may be path-like, so raw IDs never appear in StateStore filename keys.
    const key = workspaceStateKey(workspace.scope);
    const schedule = (await this.options.store.read<RsiSchedule>("rsi-schedule", key)) ?? {};
    const completed: RsiSchedule = {};
    const currentWeek = weekKey(now, workspace.timezone);
    if (schedule.lastWeekly !== currentWeek && (weekday >= weeklyDay || !schedule.lastWeekly || schedule.lastWeekly < currentWeek)) {
      await this.options.runner.runWeekly(workspace, currentWeek);
      completed.lastWeekly = currentWeek;
    }
    const monthKey = date.slice(0, 7);
    if (schedule.lastMonthly !== monthKey && (Number(date.slice(8, 10)) >= monthlyDay || !schedule.lastMonthly || schedule.lastMonthly < monthKey)) {
      await this.options.runner.runMonthly(workspace, monthKey);
      completed.lastMonthly = monthKey;
    }
    await recordRsiSchedule(this.options.store, workspace.scope, completed);
  }
}
