import type { ProjectConfig } from "../../shared/model";
import { localDateKey } from "../learning/nightly";
import type { StateStore } from "../state/store";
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

  async tick(project: ProjectConfig, now: string): Promise<void> {
    const date = localDateKey(now, project.timezone);
    const weekday = new Date(`${date}T12:00:00.000Z`).getUTCDay();
    const weeklyDay = this.options.weeklyMaintenanceDay ?? 0;
    const monthlyDay = this.options.monthlyMaintenanceDay ?? 1;
    const schedule = (await this.options.store.read<{ lastWeekly?: string; lastMonthly?: string }>("rsi-schedule", project.id)) ?? {};
    const currentWeek = weekKey(now, project.timezone);
    if (schedule.lastWeekly !== currentWeek && (weekday >= weeklyDay || !schedule.lastWeekly || schedule.lastWeekly < currentWeek)) {
      await this.options.runner.runWeekly(project, currentWeek);
      schedule.lastWeekly = currentWeek;
    }
    const monthKey = date.slice(0, 7);
    if (schedule.lastMonthly !== monthKey && (Number(date.slice(8, 10)) >= monthlyDay || !schedule.lastMonthly || schedule.lastMonthly < monthKey)) {
      await this.options.runner.runMonthly(project, monthKey);
      schedule.lastMonthly = monthKey;
    }
    await this.options.store.write("rsi-schedule", project.id, schedule);
  }
}
