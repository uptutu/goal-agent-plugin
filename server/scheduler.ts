import { randomUUID } from "node:crypto";
import { GoalRecordSchema, type Effect, type GoalRecord, type WorkflowRun } from "../shared/model";
import type { ProjectConfig } from "../shared/project";
import { diagnoseRunFailure } from "./execution/failure";
import { transitionGoal } from "./goals/lifecycle";
import { GoalRecoveryService } from "./goals/recovery";
import { settleConfirmedMergeReceipt, settleStoppedRun } from "./recovery";
import { StateStore } from "./state/store";

export type SchedulerServices = {
  run: (workspaceId: string, goal: GoalRecord) => Promise<void>;
  scan?: (workspaceId: string) => Promise<void>;
  nightly?: (workspaceId: string) => Promise<void>;
  maintenance?: (workspaceId: string) => Promise<void>;
};
export type ExecutionLockStatus = "pending" | "confirmed" | "failed" | "unknown";
/**
 * One lock per Goal.
 *
 * `pending` is an execution in flight and its lease covers the run. `confirmed` is a settled
 * dispatch: the lease has expired — a settled Goal must never hold the Workspace for an hour —
 * and `nextAttemptAt` says when it may be dispatched again. That is how a Goal waiting on CI, a
 * veto window, or a person is revisited on the next normal tick. `failed` and `unknown` locks
 * are re-dispatchable: the execution they described is gone.
 */
export type ExecutionLock = {
  executionId: string;
  goalId: string;
  step: string;
  leaseExpiresAt: string;
  status: ExecutionLockStatus;
  /** Earliest time a settled Goal may be dispatched again. */
  nextAttemptAt?: string;
  /** Note for the operations log. */
  note?: string;
};
export type SchedulerOptions = {
  store: StateStore;
  services: SchedulerServices;
  /**
   * Live availability gate checked before any run, scan, nightly, or maintenance work.
   * Implementations resolve the Workspace through Paseo and return false for archived, missing,
   * or inaccessible Workspaces. Non-Git Workspaces remain available to read-only work and are
   * blocked separately by `isWorkspaceExecutable`.
   */
  isWorkspaceAvailable?: (workspaceId: string) => Promise<boolean>;
  /** Execution-only gate; read-only scans/nightly/maintenance use `isWorkspaceAvailable`. */
  isWorkspaceExecutable?: (workspaceId: string) => Promise<boolean>;
  now?: () => string;
  tickMs?: number;
  /** Lease that covers one execution. */
  runLeaseMs?: number;
  /** Delay before a settled Goal is dispatched again. Defaults to the tick interval. */
  retryMs?: number;
  pendingStoppedRunSettlements?: readonly string[];
};

/** A bound Project scope and its pause state, read from the persisted configuration. */
type ProjectEntry = Pick<ProjectConfig, "scope" | "paused" | "automationMode" | "conflictReason">;
/**
 * Goals the scheduler may dispatch.
 *
 * `verifying` is dispatchable because an interrupted verification has to be noticed: without it
 * a Goal that died between implementation and review would stay `verifying` forever. A cooldown
 * Goal is waiting, not waiting to be executed, so it is not dispatchable.
 * `merging` is dispatchable for the same reason: a Goal that died between "the merge was
 * decided" and "the merge effect was recorded" has to be noticed and continued.
 */
const ACTIVE_GOAL_STATUSES = new Set(["approved", "ready", "planning", "pr-open", "running", "reviewing", "verifying", "merging"]);
const isDispatchable = (goal: GoalRecord): boolean =>
  !goal.archivedAt && !goal.deletedAt
  && !["paused", "canceled", "rejected", "blocked", "failed", "merged"].includes(goal.status)
  && (ACTIVE_GOAL_STATUSES.has(goal.status) || Boolean(goal.recoveryRequest));

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private background = new Set<Promise<void>>();
  /**
   * The global work queue.
   *
   * Execution stays globally serial: one Goal runs at a time across every Project, so
   * repositories, ports, databases, and verification environments cannot collide. The queue is
   * the only place a run happens, which also keeps the tick short: a tick claims the Goals it
   * may start and returns, and the queue runs them one after another.
   */
  private queue: Promise<void> = Promise.resolve();
  /** Goal ids that are waiting in the queue; a Goal is never queued twice. */
  private queued = new Set<string>();
  private store: StateStore;
  private services: SchedulerServices;
  private isWorkspaceAvailable?: (workspaceId: string) => Promise<boolean>;
  private isWorkspaceExecutable?: (workspaceId: string) => Promise<boolean>;
  private now: () => string;
  private tickMs: number;
  private runLeaseMs: number;
  private retryMs: number;
  private pendingStoppedRunSettlements: Set<string>;

  constructor({ store, services, isWorkspaceAvailable, isWorkspaceExecutable, now = () => new Date().toISOString(), tickMs = 30_000, runLeaseMs = 3_600_000, retryMs, pendingStoppedRunSettlements }: SchedulerOptions) {
    this.store = store; this.services = services; this.isWorkspaceAvailable = isWorkspaceAvailable;
    this.isWorkspaceExecutable = isWorkspaceExecutable; this.now = now; this.tickMs = tickMs;
    this.runLeaseMs = runLeaseMs; this.retryMs = retryMs ?? tickMs;
    this.pendingStoppedRunSettlements = new Set(pendingStoppedRunSettlements);
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, this.tickMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
    await this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.allSettled([this.queue, ...this.background]);
  }

  private schedule(work: (() => Promise<void>) | undefined): void {
    if (!work) return;
    const task = Promise.resolve().then(work).catch(() => undefined).finally(() => this.background.delete(task));
    this.background.add(task);
  }

  private live(lock: ExecutionLock): boolean {
    return Date.parse(lock.leaseExpiresAt) > Date.parse(this.now());
  }

  /**
   * Whether a lock still holds its Goal.
   *
   * A pending lock is an execution in flight and holds the Goal until its lease ends. A settled
   * lock holds the Goal only until its next attempt is due, so a Goal waiting on CI or a veto
   * window is revisited on the next tick instead of waiting out an hour-long lease. A failed or
   * recovered lock holds nothing: the execution it described is gone.
   */
  private holdsDispatch(lock: ExecutionLock): boolean {
    if (lock.status === "pending") return this.live(lock);
    if (lock.status === "confirmed") {
      // A live lease still holds the Goal: it is either an execution that has not settled yet
      // or a lease written before the retry cadence existed.
      if (this.live(lock)) return true;
      if (!lock.nextAttemptAt) return false;
      return Date.parse(lock.nextAttemptAt) > Date.parse(this.now());
    }
    return false;
  }

  /**
   * Queues a Goal for execution.
   *
   * The tick only claims the Goal and hands the work over. Awaiting the run inside the tick would
   * hold the tick — and with it the boot, every RPC, and the agent turn hook — for as long as the
   * execution takes, and the planner agent of that execution waits for the same hook. The queue
   * runs the work one Goal at a time, so execution stays globally serial.
   */
  private enqueue(workspaceId: string, goal: GoalRecord, lock: ExecutionLock): void {
    this.queued.add(goal.id);
    const work = async () => {
      // A Goal can wait in the queue for a long time — behind another Project's execution, or
      // behind a run that waited for a person. Everything that decides whether this Goal may
      // start is re-read here, right before it starts: the Goal itself, the Project it belongs
      // to, and the lock that owns the dispatch. A Goal that was canceled, paused, or blocked in
      // the meantime must not start, and a Project that was paused or archived must not run.
      const eligible = await this.eligible(workspaceId, goal.id, lock);
      if (!eligible.ok) {
        await this.settleGoal(eligible.goal ?? { ...goal }, lock);
        return;
      }
      try {
        await this.services.run(workspaceId, eligible.goal);
      } catch (error) {
        if (!await this.settleConfirmedMerge(eligible.goal, lock)) {
          await this.failGoal(eligible.goal, lock, error);
        }
        return;
      }
      await this.settleGoal(eligible.goal, lock);
    };
    this.queue = this.queue
      .then(work)
      .catch(() => undefined)
      .finally(() => { this.queued.delete(goal.id); });
  }

  /**
   * Whether a queued Goal may still start.
   *
   * The tick checked the same gates when it claimed the Goal, but the Goal may have waited in
   * the queue in between. The check is repeated here, against the state as it is now.
   */
  private async eligible(workspaceId: string, goalId: string, lock: ExecutionLock): Promise<{ ok: true; goal: GoalRecord } | { ok: false; goal?: GoalRecord }> {
    const stored = await this.store.read<GoalRecord>("goals", goalId);
    if (!stored) return { ok: false };
    let goal: GoalRecord;
    try {
      goal = GoalRecordSchema.parse(stored);
    } catch {
      return { ok: false, goal: stored };
    }
    if (!isDispatchable(goal) || goal.archivedAt || goal.deletedAt) return { ok: false, goal };
    if (goal.workspaceId !== workspaceId) return { ok: false, goal };
    // The lock has to still be the one this dispatch owns. A recovery that reclaimed it, or a
    // person that released the Goal, means the dispatch is no longer the owner of the Goal.
    const current = await this.store.read<ExecutionLock>("locks", goalId);
    if (!current || current.executionId !== lock.executionId) return { ok: false, goal };
    const config = (await this.store.list<ProjectEntry>("project-configs")).find((item) => item.scope === workspaceId);
    if (!config || config.paused) return { ok: false, goal };
    if (this.isWorkspaceAvailable) {
      let available = false;
      try {
        available = await this.isWorkspaceAvailable(workspaceId);
      } catch {
        available = false;
      }
      if (!available) return { ok: false, goal };
    }
    if (this.isWorkspaceExecutable) {
      let executable = false;
      try {
        executable = await this.isWorkspaceExecutable(workspaceId);
      } catch {
        executable = false;
      }
      if (!executable) return { ok: false, goal };
    }
    return { ok: true, goal };
  }

  /**
   * Releases the lease of a finished dispatch and schedules the next attempt.
   *
   * The lease expires immediately: a settled Goal is waiting, not executing, so it must not
   * reserve the Workspace. The next attempt keeps the Goal moving — a Goal waiting on CI or a
   * veto window is checked again on the next normal tick.
   */
  private async settleGoal(goal: GoalRecord, lock: ExecutionLock): Promise<void> {
    const current = await this.store.read<GoalRecord>("goals", goal.id);
    const settled: ExecutionLock = { ...lock, status: "confirmed", leaseExpiresAt: this.now() };
    if (current && isDispatchable(current) && !current.archivedAt && !current.deletedAt) {
      settled.nextAttemptAt = new Date(Date.parse(this.now()) + this.retryMs).toISOString();
    }
    await this.writeLock(goal.id, settled);
  }

  /**
   * Finishes local bookkeeping after delivery persisted a merge receipt. A failed write or
   * concurrent update leaves the dispatch pending so the next tick can retry from the receipt.
   */
  private async settleConfirmedMerge(goal: GoalRecord, lock?: ExecutionLock, knownReceipt?: Effect): Promise<boolean> {
    const receipt = knownReceipt ?? await this.store.read<Effect>("effects", `${goal.id}-merge`);
    if (receipt?.kind !== "merge" || receipt.status !== "confirmed" || receipt.goalId !== goal.id) return false;
    const settled = await settleConfirmedMergeReceipt(this.store, goal, receipt, this.now);
    if (settled && lock && (lock.status === "pending" || lock.status === "unknown")) await this.settleGoal(goal, lock);
    return true;
  }

  private async failGoal(goal: GoalRecord, lock: ExecutionLock, error: unknown): Promise<void> {
    // A failed dispatch releases the lease as well: the Workspace must not stay reserved for a
    // run that no longer exists.
    await this.writeLock(goal.id, { ...lock, status: "failed", leaseExpiresAt: this.now() });
    const current = await this.store.read<GoalRecord>("goals", goal.id);
    if (current && !["paused", "canceled", "rejected", "merged", "failed", "blocked"].includes(current.status)) {
      try {
        const failed = transitionGoal(current, { type: "fail", reason: String(error) });
        const request = current.recoveryRequest;
        if (request?.automaticRepair && !await this.store.read<WorkflowRun>("runs", request.targetRunId)) {
          delete failed.recoveryRequest;
        }
        await this.store.compareAndSwap<GoalRecord>("goals", goal.id,
          stored => stored?.status === current.status && stored.revision === current.revision,
          failed);
      } catch {
        // A concurrent stop owns the Goal state; the lock is released either way.
      }
    }
    const runs = (await this.store.list<WorkflowRun>("runs"))
      .filter(run => run.goalId === goal.id).sort((left, right) => right.attempt - left.attempt);
    const run = runs[0];
    if (goal.recoveryRequest?.automaticRepair && run?.id !== goal.recoveryRequest.targetRunId) return;
    const uncertainStop = (error as { code?: string })?.code === "EFFECT_UNKNOWN";
    if (!run || run.finishedAt && !uncertainStop) return;
    const settledGoal = await this.store.read<GoalRecord>("goals", goal.id);
    const stopped = settledGoal && ["paused", "canceled", "rejected", "blocked", "failed"].includes(settledGoal.status);
    const reason = uncertainStop ? String(error) : stopped ? settledGoal.blockedReason ?? `Goal ${settledGoal.status}` : String(error);
    const finishedAt = uncertainStop || settledGoal?.status === "paused" || settledGoal?.status === "blocked" && /permission/i.test(settledGoal.blockedReason ?? "")
      ? undefined
      : this.now();
    const settledRun: WorkflowRun = { ...run, status: stopped ? settledGoal!.status : "failed", stopReason: reason };
    if (settledRun.status === "failed") {
      settledRun.failureDiagnosis ??= await diagnoseRunFailure(this.store, settledRun, reason);
    }
    const knownAgentId = reason.match(/(?:Late )?Agent ([^\s]+)/)?.[1];
    if (knownAgentId) settledRun.agentIds = [...new Set([...(settledRun.agentIds ?? []), knownAgentId])];
    if (finishedAt) settledRun.finishedAt = finishedAt;
    else delete settledRun.finishedAt;
    await this.store.compareAndSwap("runs", run.id,
      (stored: WorkflowRun | null) => stored?.goalId === goal.id && (!stored.finishedAt || uncertainStop),
      settledRun);
  }

  /**
   * Writes the lock of a dispatch, but only while this dispatch still owns it.
   *
   * A lock that was reclaimed in the meantime — by the state recovery, or by a person who
   * released the Goal — belongs to someone else now, and a late write would resurrect a lease
   * for an execution that is not running.
   */
  private async writeLock(goalId: string, lock: ExecutionLock): Promise<boolean> {
    return this.store.compareAndSwap<ExecutionLock>("locks", goalId,
      current => current?.executionId === lock.executionId, lock);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const goalId of this.pendingStoppedRunSettlements) {
        if (this.queued.has(goalId)) continue;
        const settled = await settleStoppedRun(this.store, goalId, this.now).catch(() => false);
        if (settled) this.pendingStoppedRunSettlements.delete(goalId);
      }
      const goals = await this.store.list<GoalRecord>("goals");
      const configs = await this.store.list<ProjectEntry>("project-configs");
      const configById = new Map(configs.map((config) => [config.scope, config]));
      const locks = await this.store.list<ExecutionLock>("locks");
      let repairCandidates: Map<string, WorkflowRun> | undefined;
      const mergeReceipts = new Map<string, Effect>();
      for (const effect of await this.store.list<Effect>("effects")) {
        if (effect.kind !== "merge" || effect.status !== "confirmed") continue;
        if (!mergeReceipts.has(effect.goalId) || effect.id === `${effect.goalId}-merge`) mergeReceipts.set(effect.goalId, effect);
      }
      const workspaceByGoal = new Map<string, string>();
      const activeGoalIds = new Set<string>();
      for (const goal of goals) {
        if (goal.workspaceId) workspaceByGoal.set(goal.id, goal.workspaceId);
        if (isDispatchable(goal)) activeGoalIds.add(goal.id);
      }
      const availability = new Map<string, boolean>();
      const executable = new Map<string, boolean>();
      const available = async (workspaceId: string): Promise<boolean> => {
        const cached = availability.get(workspaceId);
        if (cached !== undefined) return cached;
        const result = this.isWorkspaceAvailable ? await this.isWorkspaceAvailable(workspaceId) : true;
        availability.set(workspaceId, result);
        return result;
      };
      const canExecute = async (workspaceId: string): Promise<boolean> => {
        if (!this.isWorkspaceExecutable) return true;
        const cached = executable.get(workspaceId);
        if (cached !== undefined) return cached;
        const result = await this.isWorkspaceExecutable(workspaceId);
        executable.set(workspaceId, result);
        return result;
      };
      for (const stored of goals) {
        const own = locks.find((lock) => lock.goalId === stored.id);
        const receipt = mergeReceipts.get(stored.id);
        const hadDispatch = own?.status === "pending" || own?.status === "unknown";
        if (receipt && stored.workspaceId && !this.queued.has(stored.id)
          && (hadDispatch || ["verifying", "reviewing", "pr-open", "merging", "merged", "blocked"].includes(stored.status))) {
          const settlingMerge = await this.settleConfirmedMerge(stored, own, receipt).catch(() => true);
          if (settlingMerge) continue;
        }
        const config = stored.workspaceId ? configById.get(stored.workspaceId) : undefined;
        if (stored.status === "failed" && !stored.automaticRepairSourceRunId && !stored.archivedAt && !stored.deletedAt && !receipt
          && config?.automationMode === "auto-low-risk" && !config.paused && !config.conflictReason
          && !this.queued.has(stored.id) && own?.status !== "pending" && (!own || !this.holdsDispatch(own))) {
          if (!repairCandidates) {
            repairCandidates = new Map();
            for (const run of (await this.store.list<WorkflowRun>("runs")).sort((left, right) => right.attempt - left.attempt)) {
              if (!repairCandidates.has(run.goalId)) repairCandidates.set(run.goalId, run);
            }
          }
          const source = repairCandidates.get(stored.id);
          if (source?.failureDiagnosis?.repairCandidate && source.finishedAt) {
            const recovery = new GoalRecoveryService({ store: this.store, now: this.now });
            await recovery.requestAutomaticRepair(config.scope, stored.id, source.id).catch(() => undefined);
          }
          continue;
        }
        if (!isDispatchable(stored) || stored.archivedAt || stored.deletedAt) continue;
        const goal = GoalRecordSchema.parse(stored);
        const workspaceId = goal.workspaceId;
        // Unmapped Goals (no Workspace owner, or no persisted Workspace config) are skipped
        // without any lock write — a lock confirmed without execution is a false success.
        if (!workspaceId) continue;
        if (!config || config.paused) continue;
        if (!(await available(workspaceId)) || !(await canExecute(workspaceId))) continue;
        if (own && this.holdsDispatch(own)) continue;
        if (this.queued.has(goal.id)) continue;
        // One active Goal per Workspace: any live lease for another active Goal means that
        // Workspace has work in flight (or a crashed run awaiting recovery). A confirmed lease is
        // still busy; only a terminal/paused Goal releases the Workspace for its next Goal. A
        // failed dispatch released its lease already and never reserves the Workspace.
        const busy = locks.some((lock) => lock.goalId !== goal.id && lock.status !== "failed" && this.live(lock) && activeGoalIds.has(lock.goalId) && workspaceByGoal.get(lock.goalId) === workspaceId);
        if (busy) continue;
        const executionId = randomUUID();
        const leaseExpiresAt = new Date(Date.parse(this.now()) + this.runLeaseMs).toISOString();
        const lock: ExecutionLock = { executionId, goalId: goal.id, step: "run", leaseExpiresAt, status: "pending" };
        await this.store.write("locks", goal.id, lock);
        locks.push(lock);
        this.enqueue(workspaceId, goal, lock);
      }
      for (const config of configs) {
        if (config.paused) continue;
        if (!(await available(config.scope))) continue;
        this.schedule(this.services.scan ? () => this.services.scan!(config.scope) : undefined);
        this.schedule(this.services.nightly ? () => this.services.nightly!(config.scope) : undefined);
        this.schedule(this.services.maintenance ? () => this.services.maintenance!(config.scope) : undefined);
      }
    } finally { this.running = false; }
  }
}
