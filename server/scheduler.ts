import { randomUUID } from "node:crypto";
import { GoalRecordSchema, type GoalRecord } from "../shared/model";
import { transitionGoal } from "./goals/lifecycle";
import { StateStore } from "./state/store";

export type SchedulerServices = {
  run: (workspaceId: string, goal: GoalRecord) => Promise<void>;
  scan?: (workspaceId: string) => Promise<void>;
  nightly?: (workspaceId: string) => Promise<void>;
  maintenance?: (workspaceId: string) => Promise<void>;
};
export type SchedulerOptions = {
  store: StateStore;
  services: SchedulerServices;
  /**
   * Live availability gate checked before any run, scan, nightly, or maintenance work.
   * Implementations resolve the Workspace through Paseo and return false for archived,
   * missing, inaccessible, and non-Git Workspaces (non-Git blocking is enforced here, not
   * inside worktree creation).
   */
  isWorkspaceAvailable?: (workspaceId: string) => Promise<boolean>;
  now?: () => string;
  tickMs?: number;
};

type LockRecord = { executionId: string; goalId: string; step: string; leaseExpiresAt: string; status: string };
type WorkspaceEntry = { workspaceId: string; paused?: boolean };

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private background = new Set<Promise<void>>();
  private store: StateStore;
  private services: SchedulerServices;
  private isWorkspaceAvailable?: (workspaceId: string) => Promise<boolean>;
  private now: () => string;
  private tickMs: number;

  constructor({ store, services, isWorkspaceAvailable, now = () => new Date().toISOString(), tickMs = 30_000 }: SchedulerOptions) {
    this.store = store; this.services = services; this.isWorkspaceAvailable = isWorkspaceAvailable; this.now = now; this.tickMs = tickMs;
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.tickMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
    await this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.allSettled([...this.background]);
  }

  private schedule(work: (() => Promise<void>) | undefined): void {
    if (!work) return;
    const task = Promise.resolve().then(work).catch(() => undefined).finally(() => this.background.delete(task));
    this.background.add(task);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const goals = await this.store.list<GoalRecord>("goals");
      const configs = await this.store.list<WorkspaceEntry>("workspace-configs");
      const configById = new Map(configs.map((config) => [config.workspaceId, config]));
      const locks = await this.store.list<LockRecord>("locks");
      const workspaceByGoal = new Map<string, string>();
      for (const goal of goals) if (goal.workspaceId) workspaceByGoal.set(goal.id, goal.workspaceId);
      const live = (lock: LockRecord) => Date.parse(lock.leaseExpiresAt) > Date.parse(this.now());
      const availability = new Map<string, boolean>();
      const available = async (workspaceId: string): Promise<boolean> => {
        const cached = availability.get(workspaceId);
        if (cached !== undefined) return cached;
        const result = this.isWorkspaceAvailable ? await this.isWorkspaceAvailable(workspaceId) : true;
        availability.set(workspaceId, result);
        return result;
      };
      for (const stored of goals) {
        if (!["approved", "ready", "rsi-cooldown", "pr-open", "running", "reviewing"].includes(stored.status)) continue;
        const goal = GoalRecordSchema.parse(stored);
        const workspaceId = goal.workspaceId;
        // Unmapped Goals (no Workspace owner, or no persisted Workspace config) are skipped
        // without any lock write — a lock confirmed without execution is a false success.
        if (!workspaceId) continue;
        const config = configById.get(workspaceId);
        if (!config || config.paused) continue;
        if (!(await available(workspaceId))) continue;
        const own = locks.find((lock) => lock.goalId === goal.id);
        if (own && live(own)) continue;
        // One active Goal per Workspace: a live pending or unknown lease held by another Goal
        // means that Workspace has work in flight (or a crashed run awaiting recovery).
        const busy = locks.some((lock) => lock.goalId !== goal.id && live(lock) && ["pending", "unknown"].includes(lock.status) && workspaceByGoal.get(lock.goalId) === workspaceId);
        if (busy) continue;
        const executionId = randomUUID();
        const leaseExpiresAt = new Date(Date.parse(this.now()) + 3_600_000).toISOString();
        const lock: LockRecord = { executionId, goalId: goal.id, step: "run", leaseExpiresAt, status: "pending" };
        await this.store.write("locks", goal.id, lock);
        locks.push(lock);
        try {
          await this.services.run(workspaceId, goal);
          lock.status = "confirmed";
          await this.store.write("locks", goal.id, { ...lock });
        } catch (error) {
          const current = await this.store.read<GoalRecord>("goals", goal.id);
          if (!current || ["paused", "canceled", "rejected", "merged"].includes(current.status)) continue;
          lock.status = "failed";
          await this.store.write("locks", goal.id, { ...lock });
          await this.store.write("goals", goal.id, transitionGoal(current, { type: "fail", reason: String(error) }));
        }
      }
      for (const config of configs) {
        if (config.paused) continue;
        if (!(await available(config.workspaceId))) continue;
        this.schedule(this.services.scan ? () => this.services.scan!(config.workspaceId) : undefined);
        this.schedule(this.services.nightly ? () => this.services.nightly!(config.workspaceId) : undefined);
        this.schedule(this.services.maintenance ? () => this.services.maintenance!(config.workspaceId) : undefined);
      }
    } finally { this.running = false; }
  }
}
