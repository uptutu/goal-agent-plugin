import type { WorkspaceConfig } from "../../shared/workspace";
import { localDateKey } from "../learning/nightly";
import type { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import type { MaintenanceRunner } from "../memory/maintenance";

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

  async tick(workspace: WorkspaceConfig, now: string): Promise<void> {
    const date = localDateKey(now, workspace.timezone);
    const weekday = new Date(`${date}T12:00:00.000Z`).getUTCDay();
    const weeklyDay = this.options.weeklyMaintenanceDay ?? 0;
    const monthlyDay = this.options.monthlyMaintenanceDay ?? 1;
    // `rsi-schedule` filename keys are always `workspaceStateKey(workspace.workspaceId)`: Workspace
    // IDs are opaque and may be path-like, so raw IDs never appear in StateStore filename keys.
    const key = workspaceStateKey(workspace.workspaceId);
    const schedule = (await this.options.store.read<{ lastWeekly?: string; lastMonthly?: string }>("rsi-schedule", key)) ?? {};
    const currentWeek = weekKey(now, workspace.timezone);
    if (schedule.lastWeekly !== currentWeek && (weekday >= weeklyDay || !schedule.lastWeekly || schedule.lastWeekly < currentWeek)) {
      await this.options.runner.runWeekly(workspace, currentWeek);
      schedule.lastWeekly = currentWeek;
    }
    const monthKey = date.slice(0, 7);
    if (schedule.lastMonthly !== monthKey && (Number(date.slice(8, 10)) >= monthlyDay || !schedule.lastMonthly || schedule.lastMonthly < monthKey)) {
      await this.options.runner.runMonthly(workspace, monthKey);
      schedule.lastMonthly = monthKey;
    }
    await this.options.store.write("rsi-schedule", key, schedule);
  }
}
