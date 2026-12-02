import type { WorkspaceConfig } from "../../shared/workspace";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";

export type RsiCycleState = { workspaceId: string; running: boolean; leaseExpiresAt?: string; nextScanAt?: string; failures: number; lastStatus?: string; lastStartedAt?: string };
export type CoordinatorResult<T> = { status: "completed"; report: T } | { status: "busy" | "cooling-down" | "backoff" | "ownerless"; nextScanAt?: string };

/** Stored cycle records may predate the re-key; legacy `projectId` stays migration-only. */
type StoredRsiCycleState = Partial<RsiCycleState> & { projectId?: string };

/**
 * `rsi-cycles` filename keys are always `workspaceStateKey(workspaceId)`: Workspace IDs are
 * opaque and may be path-like, so raw IDs appear only inside the record's `workspaceId`
 * identity field, never in the filename.
 */
export class RsiScanCoordinator {
  constructor(private options: { store: StateStore; now?: () => string; leaseMs?: number }) {}
  private now = this.options.now ?? (() => new Date().toISOString());

  /**
   * Normalizes a stored record without inventing an owner. A missing record belongs to the
   * Workspace being started; an existing record must name that Workspace explicitly. Legacy
   * `projectId` equality is never enough, because it can collide with an unrelated Workspace ID.
   */
  private normalize(stored: StoredRsiCycleState | null, workspaceId: string): RsiCycleState {
    const source = stored ?? {};
    return {
      workspaceId: stored ? source.workspaceId ?? "" : workspaceId,
      running: source.running ?? false,
      leaseExpiresAt: source.leaseExpiresAt,
      nextScanAt: source.nextScanAt,
      failures: source.failures ?? 0,
      lastStatus: source.lastStatus,
      lastStartedAt: source.lastStartedAt,
    };
  }

  async onMerged(workspaceId: string, mergedAt: string, cooldownMinutes = 60): Promise<void> {
    const key = workspaceStateKey(workspaceId);
    const stored = await this.options.store.read<StoredRsiCycleState>("rsi-cycles", key);
    const state = this.normalize(stored, workspaceId);
    if (stored && state.workspaceId !== workspaceId) return;
    await this.options.store.write("rsi-cycles", key, { ...state, running: false, nextScanAt: new Date(Date.parse(mergedAt) + Math.max(60, cooldownMinutes) * 60_000).toISOString(), failures: 0, lastStatus: "merged" });
  }

  async run<T extends { status: string }>(workspace: WorkspaceConfig, scan: () => Promise<T>): Promise<CoordinatorResult<T>> {
    const now = this.now();
    const key = workspaceStateKey(workspace.workspaceId);
    const stored = await this.options.store.read<StoredRsiCycleState>("rsi-cycles", key);
    const state = this.normalize(stored, workspace.workspaceId);
    if (stored && state.workspaceId !== workspace.workspaceId) return { status: "ownerless" };
    if (state.running && state.leaseExpiresAt && Date.parse(state.leaseExpiresAt) > Date.parse(now)) return { status: "busy" };
    if (state.nextScanAt && Date.parse(state.nextScanAt) > Date.parse(now)) return { status: state.lastStatus === "failed" ? "backoff" : "cooling-down", nextScanAt: state.nextScanAt };
    const claimed: RsiCycleState = { ...state, running: true, leaseExpiresAt: new Date(Date.parse(now) + (this.options.leaseMs ?? 600_000)).toISOString(), lastStartedAt: now };
    const won = await this.options.store.compareAndSwap<RsiCycleState>("rsi-cycles", key, (current) => {
      const normalized = this.normalize(current, workspace.workspaceId);
      return normalized.workspaceId === workspace.workspaceId && JSON.stringify(normalized) === JSON.stringify(state);
    }, claimed);
    if (!won) return { status: "busy" };
    try {
      const report = await scan();
      const failed = report.status === "failed";
      const failures = failed ? state.failures + 1 : 0;
      const delay = failed ? Math.min(3_600_000 * 2 ** (failures - 1), 21_600_000) : workspace.rsiCooldownMinutes * 60_000;
      const nextScanAt = new Date(Date.parse(this.now()) + delay).toISOString();
      await this.options.store.write("rsi-cycles", key, { ...claimed, running: false, nextScanAt, failures, lastStatus: failed ? "failed" : report.status });
      return { status: "completed", report };
    } catch (error) {
      const failures = state.failures + 1;
      const delay = Math.min(3_600_000 * 2 ** (failures - 1), 21_600_000);
      const nextScanAt = new Date(Date.parse(this.now()) + delay).toISOString();
      await this.options.store.write("rsi-cycles", key, { ...claimed, running: false, nextScanAt, failures, lastStatus: "failed" });
      throw error;
    }
  }
}
