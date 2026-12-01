import { randomUUID } from "node:crypto";
import { GoalRecordSchema, type GoalRecord } from "../shared/model";
import { transitionGoal } from "./goals/lifecycle";
import { StateStore } from "./state/store";

export type SchedulerServices = { run: (projectId: string, goal: GoalRecord) => Promise<void>; scan?: (projectId: string) => Promise<void>; nightly?: (projectId: string) => Promise<void>; maintenance?: (projectId: string) => Promise<void> };
export type SchedulerOptions = { store: StateStore; services: SchedulerServices; now?: () => string; tickMs?: number };

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private background = new Set<Promise<void>>();
  private store: StateStore;
  private services: SchedulerServices;
  private now: () => string;
  private tickMs: number;

  constructor({ store, services, now = () => new Date().toISOString(), tickMs = 30_000 }: SchedulerOptions) {
    this.store = store; this.services = services; this.now = now; this.tickMs = tickMs;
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
      for (const stored of goals) {
        if (!["approved", "ready", "rsi-cooldown", "pr-open", "running", "reviewing"].includes(stored.status)) continue;
        const goal = GoalRecordSchema.parse(stored);
        const lock = await this.store.read<{ executionId: string; goalId: string; step: string; leaseExpiresAt: string; status: string }>("locks", goal.id);
        if (lock && lock.status !== "unknown" && Date.parse(lock.leaseExpiresAt) > Date.parse(this.now())) continue;
        if (lock?.status === "unknown" && Date.parse(lock.leaseExpiresAt) > Date.parse(this.now())) continue;
        const executionId = randomUUID();
        const leaseExpiresAt = new Date(Date.parse(this.now()) + 3_600_000).toISOString();
        await this.store.write("locks", goal.id, { executionId, goalId: goal.id, step: "run", leaseExpiresAt, status: "pending" });
        try {
          await this.services.run(goal.projectId, goal);
          await this.store.write("locks", goal.id, { executionId, goalId: goal.id, step: "run", leaseExpiresAt, status: "confirmed" });
        } catch (error) {
          const current = await this.store.read<GoalRecord>("goals", goal.id);
          if (!current || ["paused", "canceled", "rejected", "merged"].includes(current.status)) continue;
          await this.store.write("locks", goal.id, { executionId, goalId: goal.id, step: "run", leaseExpiresAt, status: "failed" });
          await this.store.write("goals", goal.id, transitionGoal(current, { type: "fail", reason: String(error) }));
        }
      }
      const projects = await this.store.list<{ id: string; paused?: boolean }>("projects");
      for (const project of projects) {
        if (project.paused) continue;
        this.schedule(this.services.scan ? () => this.services.scan!(project.id) : undefined);
        this.schedule(this.services.nightly ? () => this.services.nightly!(project.id) : undefined);
        this.schedule(this.services.maintenance ? () => this.services.maintenance!(project.id) : undefined);
      }
    } finally { this.running = false; }
  }
}
