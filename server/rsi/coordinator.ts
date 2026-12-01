import type { ProjectConfig } from "../../shared/model";
import { StateStore } from "../state/store";

export type RsiCycleState = { projectId: string; running: boolean; leaseExpiresAt?: string; nextScanAt?: string; failures: number; lastStatus?: string; lastStartedAt?: string };
export type CoordinatorResult<T> = { status: "completed"; report: T } | { status: "busy" | "cooling-down" | "backoff"; nextScanAt?: string };

export class RsiScanCoordinator {
  constructor(private options: { store: StateStore; now?: () => string; leaseMs?: number }) {}
  private now = this.options.now ?? (() => new Date().toISOString());

  async onMerged(projectId: string, mergedAt: string, cooldownMinutes = 60): Promise<void> {
    const state = (await this.options.store.read<RsiCycleState>("rsi-cycles", projectId)) ?? { projectId, running: false, failures: 0 };
    await this.options.store.write("rsi-cycles", projectId, { ...state, running: false, nextScanAt: new Date(Date.parse(mergedAt) + Math.max(60, cooldownMinutes) * 60_000).toISOString(), failures: 0, lastStatus: "merged" });
  }

  async run<T extends { status: string }>(project: ProjectConfig, scan: () => Promise<T>): Promise<CoordinatorResult<T>> {
    const now = this.now();
    const state = (await this.options.store.read<RsiCycleState>("rsi-cycles", project.id)) ?? { projectId: project.id, running: false, failures: 0 };
    if (state.running && state.leaseExpiresAt && Date.parse(state.leaseExpiresAt) > Date.parse(now)) return { status: "busy" };
    if (state.nextScanAt && Date.parse(state.nextScanAt) > Date.parse(now)) return { status: state.lastStatus === "failed" ? "backoff" : "cooling-down", nextScanAt: state.nextScanAt };
    const claimed: RsiCycleState = { ...state, running: true, leaseExpiresAt: new Date(Date.parse(now) + (this.options.leaseMs ?? 600_000)).toISOString(), lastStartedAt: now };
    const won = await this.options.store.compareAndSwap<RsiCycleState>("rsi-cycles", project.id, (current) => JSON.stringify(current ?? { projectId: project.id, running: false, failures: 0 }) === JSON.stringify(state), claimed);
    if (!won) return { status: "busy" };
    try {
      const report = await scan();
      const failed = report.status === "failed";
      const failures = failed ? state.failures + 1 : 0;
      const delay = failed ? Math.min(3_600_000 * 2 ** (failures - 1), 21_600_000) : project.rsiCooldownMinutes * 60_000;
      const nextScanAt = new Date(Date.parse(this.now()) + delay).toISOString();
      await this.options.store.write("rsi-cycles", project.id, { ...claimed, running: false, nextScanAt, failures, lastStatus: failed ? "failed" : report.status });
      return { status: "completed", report };
    } catch (error) {
      const failures = state.failures + 1;
      const delay = Math.min(3_600_000 * 2 ** (failures - 1), 21_600_000);
      const nextScanAt = new Date(Date.parse(this.now()) + delay).toISOString();
      await this.options.store.write("rsi-cycles", project.id, { ...claimed, running: false, nextScanAt, failures, lastStatus: "failed" });
      throw error;
    }
  }
}
