import { randomUUID } from "node:crypto";
import type { ProjectConfig } from "../../shared/project";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";

export type RsiCycleState = { workspaceId: string; running: boolean; leaseId?: string; leaseExpiresAt?: string; nextScanAt?: string; failures: number; lastStatus?: string; lastStartedAt?: string; lastMergedAt?: string };
type SettledReport<T> = Omit<T, "nextScanAt"> & { nextScanAt?: string };
export type CoordinatorResult<T> = { status: "completed"; report: SettledReport<T> } | { status: "busy" | "cooling-down" | "backoff" | "ownerless"; nextScanAt?: string };

/** Stored cycle records may predate the re-key; legacy `projectId` stays migration-only. */
type StoredRsiCycleState = Partial<RsiCycleState> & { projectId?: string };

const defaultLeaseMs = 600_000;
const scanOverheadMs = 60_000;
const activeScans = new Set<string>();
const pendingCycleWrites = new Map<string, Promise<boolean>>();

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
      leaseId: source.leaseId,
      leaseExpiresAt: source.leaseExpiresAt,
      nextScanAt: source.nextScanAt,
      failures: source.failures ?? 0,
      lastStatus: source.lastStatus,
      lastStartedAt: source.lastStartedAt,
      lastMergedAt: source.lastMergedAt,
    };
  }

  private async updateCycle(workspaceId: string, update: (state: RsiCycleState) => RsiCycleState | undefined): Promise<{ state: RsiCycleState; updated: boolean } | undefined> {
    const key = workspaceStateKey(workspaceId);
    while (true) {
      const stored = await this.options.store.read<StoredRsiCycleState>("rsi-cycles", key);
      const state = this.normalize(stored, workspaceId);
      if (state.workspaceId !== workspaceId) return;
      const updated = update(state);
      if (!updated) return { state, updated: false };
      if (await this.compareCycle(key, stored, updated)) return { state: updated, updated: true };
    }
  }

  private processKey(key: string): string {
    return JSON.stringify([this.options.store.root, key]);
  }

  private async compareCycle(key: string, stored: StoredRsiCycleState | null, updated: RsiCycleState): Promise<boolean> {
    const processKey = this.processKey(key);
    const previous = pendingCycleWrites.get(processKey);
    const write = () => this.options.store.compareAndSwap<StoredRsiCycleState>("rsi-cycles", key,
      (current) => JSON.stringify(current) === JSON.stringify(stored), updated);
    const pending = previous ? previous.then(write, write) : write();
    pendingCycleWrites.set(processKey, pending);
    try {
      return await pending;
    } finally {
      if (pendingCycleWrites.get(processKey) === pending) pendingCycleWrites.delete(processKey);
    }
  }

  async onMerged(workspaceId: string, mergedAt: string, cooldownMinutes = 60): Promise<void> {
    const minimumNextScanAt = new Date(Date.parse(mergedAt) + Math.max(60, cooldownMinutes) * 60_000).toISOString();
    await this.updateCycle(workspaceId, (state) => ({
      ...state,
      nextScanAt: state.lastStatus === "merged" && state.nextScanAt && Date.parse(state.nextScanAt) > Date.parse(minimumNextScanAt)
        ? state.nextScanAt : minimumNextScanAt,
      lastMergedAt: state.lastMergedAt && Date.parse(state.lastMergedAt) > Date.parse(mergedAt) ? state.lastMergedAt : mergedAt,
      failures: 0,
      lastStatus: "merged",
    }));
  }

  async run<T extends { status: string; nextScanAt?: string }>(
    workspace: ProjectConfig,
    scan: () => Promise<T>,
    onSettled?: (report: SettledReport<T>) => void | Promise<void>,
  ): Promise<CoordinatorResult<T>> {
    const key = workspaceStateKey(workspace.scope);
    const processKey = this.processKey(key);
    const stored = await this.options.store.read<StoredRsiCycleState>("rsi-cycles", key);
    const state = this.normalize(stored, workspace.scope);
    if (stored && state.workspaceId !== workspace.scope) return { status: "ownerless" };
    if (activeScans.has(processKey)) return { status: "busy" };
    const now = this.now();
    if (state.running && state.leaseExpiresAt && Date.parse(state.leaseExpiresAt) > Date.parse(now)) return { status: "busy" };
    if (state.nextScanAt && Date.parse(state.nextScanAt) > Date.parse(now)) return { status: state.lastStatus === "failed" ? "backoff" : "cooling-down", nextScanAt: state.nextScanAt };
    const leaseId = randomUUID();
    const leaseMs = Math.max(this.options.leaseMs ?? defaultLeaseMs, workspace.rsiPolicy.maxScanDurationMs + scanOverheadMs);
    const claimed: RsiCycleState = {
      ...state, running: true, leaseId, leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(), lastStartedAt: now,
    };
    activeScans.add(processKey);
    try {
      if (!await this.compareCycle(key, stored, claimed)) return { status: "busy" };

      let report: T;
      try {
        report = await scan();
      } catch (error) {
        await this.finish(workspace, claimed, "failed");
        throw error;
      }
      const settled = await this.finish(workspace, claimed, report.status);
      const settledReport = { ...report, nextScanAt: settled?.state.nextScanAt };
      if (settled?.updated) await onSettled?.(settledReport);
      return { status: "completed", report: settledReport };
    } finally {
      activeScans.delete(processKey);
    }
  }

  private async finish(workspace: ProjectConfig, claimed: RsiCycleState, status: string) {
    const completedAt = Date.parse(this.now());
    return this.updateCycle(workspace.scope, (state) => {
      if (!state.running || state.leaseId !== claimed.leaseId) return;
      const released = { ...state, running: false, leaseId: undefined, leaseExpiresAt: undefined };
      const mergedDuringScan = state.lastStatus === "merged"
        && (state.lastMergedAt !== claimed.lastMergedAt || state.nextScanAt !== claimed.nextScanAt);
      if (mergedDuringScan) return released;
      const failures = status === "failed" ? state.failures + 1 : 0;
      const delay = failures ? Math.min(3_600_000 * 2 ** (failures - 1), 21_600_000) : workspace.rsiCooldownMinutes * 60_000;
      const nextScanAt = new Date(completedAt + delay).toISOString();
      return { ...released, nextScanAt, failures, lastStatus: status };
    });
  }
}
