import type { RunMemoryTraceEntry, WorkflowRun } from "../../shared/model";
import type { AgentLaunch } from "../provider";
import { StateStore } from "../state/store";

export type PendingMemoryInjection = {
  entries: RunMemoryTraceEntry[];
  specHash?: string;
  at: string;
};

/**
 * Execution checkpoint.
 *
 * A crash between "the worktree exists" and "the pipeline wrote the run record" loses every
 * handle the recovery needs: the execution Workspace, its directory, and the planner and
 * implementation agents. Without them the interrupted run cannot be resumed — it can only be
 * replayed, which duplicates work and can duplicate external effects.
 *
 * The checkpoint is written the moment each handle is created, so recovery always finds the
 * handles of an interrupted execution. It lives in its own collection instead of on the run
 * record: the run record is written by the pipeline at its own pace, and two writers on one
 * record would race.
 */
export type ExecutionCheckpoint = {
  schemaVersion: 1;
  runId: string;
  goalId: string;
  /** Project scope that owns the run; absent on pre-migration runs. */
  ownerWorkspaceId?: string;
  /** The ephemeral Paseo Workspace that holds the execution worktree. */
  executionWorkspaceId?: string;
  /** Directory of the execution worktree; the recovery reads and writes here. */
  worktreePath?: string;
  /** Planner agent, created before any code is touched. */
  plannerAgentId?: string;
  /** Implementation agent, created after the plan is accepted. */
  implementationAgentId?: string;
  pendingAgentLaunch?: "planner" | "implementation";
  pendingAgentLaunchReason?: string;
  /**
   * Launch settings of the run. A resumed implementation has to start with the same provider and
   * model as the interrupted one, and the catalog may have changed in the meantime.
   */
  providerLaunch?: AgentLaunch;
  memoryInjection?: PendingMemoryInjection | null;
  stage: "planning" | "implementing" | "implemented";
  updatedAt: string;
};

export type ExecutionCheckpointUpdate = {
  runId: string;
  goalId: string;
  ownerWorkspaceId?: string;
  executionWorkspaceId?: string;
  worktreePath?: string;
  plannerAgentId?: string;
  implementationAgentId?: string;
  pendingAgentLaunch?: "planner" | "implementation" | null;
  pendingAgentLaunchReason?: string | null;
  providerLaunch?: AgentLaunch;
  memoryInjection?: PendingMemoryInjection | null;
  stage?: ExecutionCheckpoint["stage"];
};

export const EXECUTION_CHECKPOINT_COLLECTION = "execution-checkpoints";

/**
 * The checkpoint surface the executor uses. `get` lets a resumed run find the handles of the
 * run it continues; `record` persists them the moment they exist.
 */
export type ExecutionCheckpointStore = {
  record: (run: WorkflowRun, update: ExecutionCheckpointUpdate) => Promise<void>;
  get: (runId: string) => Promise<ExecutionCheckpoint | null>;
};

export class ExecutionCheckpointService {
  private now: () => string;
  constructor(private options: { store: StateStore; now?: () => string }) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Merges an update into the checkpoint and persists it together with the run record.
   *
   * The run record is written as well because the pipeline only persists the run once the
 * execution returns; a crash in between would leave the run without the handles the recovery
 * needs to resume it.
   */
  async record(run: WorkflowRun, update: ExecutionCheckpointUpdate): Promise<ExecutionCheckpoint> {
    const existing = await this.get(update.runId);
    const checkpoint: ExecutionCheckpoint = {
      schemaVersion: 1,
      runId: update.runId,
      goalId: update.goalId,
      ownerWorkspaceId: update.ownerWorkspaceId ?? existing?.ownerWorkspaceId,
      executionWorkspaceId: update.executionWorkspaceId ?? existing?.executionWorkspaceId,
      worktreePath: update.worktreePath ?? existing?.worktreePath,
      plannerAgentId: update.plannerAgentId ?? existing?.plannerAgentId,
      implementationAgentId: update.implementationAgentId ?? existing?.implementationAgentId,
      pendingAgentLaunch: update.pendingAgentLaunch === null ? undefined : update.pendingAgentLaunch ?? existing?.pendingAgentLaunch,
      pendingAgentLaunchReason: update.pendingAgentLaunchReason === null ? undefined : update.pendingAgentLaunchReason ?? existing?.pendingAgentLaunchReason,
      providerLaunch: update.providerLaunch ?? existing?.providerLaunch,
      memoryInjection: update.memoryInjection === undefined ? existing?.memoryInjection : update.memoryInjection,
      stage: update.stage ?? existing?.stage ?? "planning",
      updatedAt: this.now(),
    };
    const latestRun = await this.options.store.read<WorkflowRun>("runs", run.id);
    const persistedRun = {
      ...run,
      ...(latestRun ? {
        status: latestRun.status,
        currentStep: latestRun.currentStep,
        stopReason: latestRun.stopReason,
        finishedAt: latestRun.finishedAt,
      } : {}),
      ...(checkpoint.ownerWorkspaceId ? { ownerWorkspaceId: checkpoint.ownerWorkspaceId } : {}),
      ...(checkpoint.executionWorkspaceId ? { workspaceId: checkpoint.executionWorkspaceId } : {}),
      ...(checkpoint.worktreePath ? { worktreePath: checkpoint.worktreePath } : {}),
    };
    const persistRun = async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const latestRun = await this.options.store.read<WorkflowRun>("runs", run.id);
      const preserveLifecycle = latestRun && (latestRun.finishedAt
        || ["paused", "canceled", "rejected", "blocked", "failed", "merged"].includes(latestRun.status));
        const candidate = {
          ...persistedRun,
        ...(preserveLifecycle ? {
            status: latestRun.status,
            currentStep: latestRun.currentStep,
            stopReason: latestRun.stopReason,
            finishedAt: latestRun.finishedAt,
          } : {}),
        };
        const saved = await this.options.store.compareAndSwap<WorkflowRun>("runs", run.id,
          current => JSON.stringify(current) === JSON.stringify(latestRun), candidate);
        if (saved) return;
      }
      throw new Error(`Run ${run.id} changed repeatedly while its checkpoint was being recorded`);
    };
    if (update.memoryInjection === null && existing?.memoryInjection) {
      await persistRun();
      await this.options.store.write(EXECUTION_CHECKPOINT_COLLECTION, checkpoint.runId, checkpoint);
    } else {
      await this.options.store.write(EXECUTION_CHECKPOINT_COLLECTION, checkpoint.runId, checkpoint);
      await persistRun();
    }
    return checkpoint;
  }

  async get(runId: string): Promise<ExecutionCheckpoint | null> {
    return this.options.store.read<ExecutionCheckpoint>(EXECUTION_CHECKPOINT_COLLECTION, runId);
  }

  /** The newest checkpoint of a Goal, across every attempt. */
  async latestForGoal(goalId: string): Promise<ExecutionCheckpoint | null> {
    const checkpoints = await this.options.store.list<ExecutionCheckpoint>(EXECUTION_CHECKPOINT_COLLECTION);
    const owned = checkpoints.filter((item) => item.goalId === goalId);
    if (!owned.length) return null;
    return owned.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  }
}

export function asCheckpointStore(service: ExecutionCheckpointService): ExecutionCheckpointStore {
  return {
    record: async (run, update) => { await service.record(run, update); },
    get: (runId) => service.get(runId),
  };
}
