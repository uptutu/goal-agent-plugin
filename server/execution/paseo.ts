import type { PaseoApi, PaseoAgentHandle } from "../paseo-types";
import type { GoalRecord, RunMemoryTraceEntry, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { GitDelivery } from "../delivery/github";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";
type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;
import { parsePlanningResponse } from "../goals/clarification";
import { waitForAgentFinish } from "./wait";
import { resolveAgentLaunch, type AgentLaunch } from "../provider";
import type { ExecutionCheckpoint, ExecutionCheckpointStore, ExecutionCheckpointUpdate, PendingMemoryInjection } from "./checkpoint";
import { PROJECT_WORKFLOW_CONTRACT } from "../prompts/workflow";
import { withAgentLanguage } from "../prompts/user-facing";
import { readHeadCommit, requireBaseCommit } from "../projects/base-branch";
import { ensureWorkflowBranches } from "../projects/workflow-branches";
import { assertWorkflowBootstrapSpec, workflowBootstrapIncludesBranches } from "../projects/workflow";
import type { StateStore } from "../state/store";
import { beginWorkflowBranchReview, completeWorkflowBranchInitialization } from "../projects/workflow-branch-review";
import { configureAgentCommitIdentity } from "./git-identity";

export type Notifier = (input: { title: string; body: string; goalId: string }) => Promise<void>;
export type PreparedMemoryContext = { context: string; references: RunMemoryTraceEntry[]; onInjected: () => Promise<void> };
export type MemoryContextBuilder = (workspaceId: string, goal: GoalRecord, run: WorkflowRun) => Promise<string | PreparedMemoryContext>;
/**
 * The checkpoint store of a run: the handles are persisted as soon as they exist.
 *
 * The pipeline only writes the run record when the execution returns, so a crash in between
 * would leave nothing to recover from: the worktree, the planner, and the implementation agent
 * would all be lost, and the run could only be replayed.
 */
export type CheckpointHook = ExecutionCheckpointStore;
/** Resolves the Project that owns a run, so an interrupted run can be continued. */
export type WorkspaceResolver = (scope: string) => Promise<ProjectConfig | null>;
/** The handle of an execution Workspace, whether it was just created or referenced. */
type ExecutionWorkspaceHandle = Awaited<ReturnType<PaseoApi["workspaces"]["create"]>>;
export type ExecutionResult =
  | { status: "idle"; workspaceId: string; agentId: string; headSha?: string; lastMessage: string; usage?: WorkflowRun["usage"] }
  | { status: "permission"; workspaceId: string; agentId: string; pendingPermissions: unknown[] }
  | { status: "error" | "timeout"; workspaceId: string; agentId: string; error: string };

/**
 * What is known about an agent session that a stopped attempt left behind.
 *
 * `live` means the session may still write to the worktree, `stopped` means it cannot write
 * any more, and `unknown` means the session could not be read: nothing may be restarted then,
 * because a still-running session and a new task would edit the same worktree.
 */
type AgentActivity = { kind: "live" } | { kind: "stopped" } | { kind: "unknown"; reason: string };

const LIVE_AGENT_STATUSES = new Set(["running", "initializing"]);
const STOPPED_AGENT_STATUSES = new Set(["idle", "error", "closed"]);

export class PaseoExecutor {
  private injectedContexts = new WeakSet<PreparedMemoryContext>();
  constructor(private options: { paseo: PaseoApi; notifier?: Notifier; command?: CommandRunner; isStopped?: (goalId: string) => Promise<boolean>; assertMayContinue?: (goalId: string, runId: string) => Promise<void>; claimExecution?: (workspace: ProjectConfig) => Promise<void>; workflowBranchStore?: StateStore; memoryContext?: MemoryContextBuilder; recoverMemoryInjection?: (goal: GoalRecord, run: WorkflowRun, pending: PendingMemoryInjection) => Promise<void>; checkpoint?: CheckpointHook; workspaceFor?: WorkspaceResolver; beforeAgentLaunch?: (goal: GoalRecord, run?: WorkflowRun) => Promise<void>; workflowGate?: (workspace: ProjectConfig, goal: GoalRecord) => Promise<void>; agentLocale?: () => Promise<string | undefined> }) {}

  private async checkpoint(run: WorkflowRun, update: ExecutionCheckpointUpdate): Promise<void> {
    await this.options.checkpoint?.record(run, update);
  }

  private async launchAgent(
    handle: ExecutionWorkspaceHandle,
    goal: GoalRecord,
    run: WorkflowRun,
    kind: "planner" | "implementation",
    create: () => Promise<PaseoAgentHandle>,
    update: ExecutionCheckpointUpdate,
  ): Promise<PaseoAgentHandle> {
    await this.checkpoint(run, { ...update, pendingAgentLaunch: kind, pendingAgentLaunchReason: null });
    try {
      if (kind === "implementation" && run.automaticRepair && goal.recoveryRequest?.automaticRepair) {
        const cwd = run.worktreePath;
        if (!cwd || !run.headSha) throw new DomainError("HEAD_CHANGED", "Automatic repair requires the recorded worktree and commit");
        const git = new GitDelivery({ cwd, command: this.options.command });
        if (await git.headSha() !== run.headSha || await git.hasTrackedChanges(cwd)) {
          throw new DomainError("HEAD_CHANGED", "The worktree changed before the automatic repair Agent could start");
        }
      }
      await this.assertNotStopped(goal, run.id);
    } catch (error) {
      try {
        await this.checkpoint(run, { ...update, pendingAgentLaunch: null, pendingAgentLaunchReason: null });
      } catch (checkpointError) {
        throw new DomainError("EFFECT_UNKNOWN", `The ${kind} Agent was not created, but its launch intent could not be cleared (${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)})`);
      }
      throw error;
    }
    const agent = await create();
    try {
      await this.assertNotStopped(goal, run.id);
    } catch (error) {
      const handleUpdate = kind === "planner" ? { ...update, plannerAgentId: agent.id } : { ...update, implementationAgentId: agent.id };
      try {
        await agent.archive?.();
        const activity = await this.agentActivity(agent);
        if (activity.kind !== "stopped") {
          throw new DomainError("EFFECT_UNKNOWN", `Late Agent ${agent.id} stop is unconfirmed (${activity.kind === "unknown" ? activity.reason : "the session may still be writing"})`);
        }
        run.agentIds = [...new Set([...(run.agentIds ?? []), agent.id])];
        await this.checkpoint(run, { ...handleUpdate, pendingAgentLaunch: null, pendingAgentLaunchReason: null });
      } catch (stopError) {
        const detail = stopError instanceof Error ? stopError.message : String(stopError);
        const reason = `agent:${agent.id}; ${detail}`;
        run.agentIds = [...new Set([...(run.agentIds ?? []), agent.id])];
        try {
          await this.checkpoint(run, { ...handleUpdate, pendingAgentLaunchReason: reason });
        } catch (checkpointError) {
          throw new DomainError("EFFECT_UNKNOWN", `Late Agent ${agent.id} stop is unconfirmed (${reason}); saving its handle also failed (${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)})`);
        }
        throw new DomainError("EFFECT_UNKNOWN", `Late Agent ${agent.id} stop is unconfirmed (${reason})`);
      }
      throw error;
    }
    run.agentIds = [...new Set([...(run.agentIds ?? []), agent.id])];
    const handleUpdate = kind === "planner" ? { ...update, plannerAgentId: agent.id } : { ...update, implementationAgentId: agent.id };
    try {
      await this.checkpoint(run, { ...handleUpdate, pendingAgentLaunch: null, pendingAgentLaunchReason: null });
    } catch (error) {
      try {
        await agent.archive?.();
        const activity = await this.agentActivity(agent);
        if (activity.kind !== "stopped") {
          throw new DomainError("EFFECT_UNKNOWN", `Agent ${agent.id} checkpoint failed and the session may still be writing`);
        }
        await this.checkpoint(run, { ...handleUpdate, pendingAgentLaunch: null, pendingAgentLaunchReason: null });
      } catch (stopError) {
        throw new DomainError("EFFECT_UNKNOWN", `Agent ${agent.id} checkpoint failed and its stop is unconfirmed (${stopError instanceof Error ? stopError.message : String(stopError)})`);
      }
      throw error;
    }
    return agent;
  }

  private async assertNotStopped(goal: GoalRecord | string, runId?: string): Promise<void> {
    if (typeof goal !== "string" && (goal.archivedAt || goal.deletedAt) || await this.options.isStopped?.(typeof goal === "string" ? goal : goal.id)) {
      throw new DomainError("INVALID_TRANSITION", "Goal paused, canceled, or rejected");
    }
    if (runId) await this.options.assertMayContinue?.(typeof goal === "string" ? goal : goal.id, runId);
  }

  /**
   * Whether the attempt of a run was stopped by a person instead of ending on its own.
   *
   * A stopped attempt is the only case in which the terminal state of its agent session is
   * stale: the session was interrupted, so its last answer belongs to the interrupted turn
 * and never to the attempt that continues the run.
   */
  private stoppedAttempt(run: WorkflowRun): boolean {
    if (run.status === "paused") return true;
    return run.status === "blocked" && /permission/i.test(run.stopReason ?? "");
  }

  private async agentActivity(agent: PaseoAgentHandle): Promise<AgentActivity> {
    const refresh = (agent as { refresh?: () => Promise<{ agent?: { status?: string } } | undefined> }).refresh;
    if (typeof refresh !== "function") return { kind: "unknown", reason: "the agent session does not report its state" };
    let snapshot: { agent?: { status?: string } } | undefined;
    try {
      snapshot = await refresh.call(agent);
    } catch (error) {
      return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
    }
    const status = snapshot?.agent?.status;
    if (status && LIVE_AGENT_STATUSES.has(status)) return { kind: "live" };
    if (status && STOPPED_AGENT_STATUSES.has(status)) return { kind: "stopped" };
    return { kind: "unknown", reason: `the agent session reports no usable state (${status ?? "none"})` };
  }

  private async readCheckpoint(runId: string): Promise<ExecutionCheckpoint | null> {
    return (await this.options.checkpoint?.get(runId)) ?? null;
  }

  private async assertInitialWorktreeHead(worktreePath: string, baseSha?: string): Promise<void> {
    const head = await readHeadCommit(worktreePath, this.options.command ?? runCommand).catch(() => null);
    if (!baseSha || head !== baseSha) {
      throw new DomainError("HEAD_CHANGED", "The unstarted worktree has no verified initial HEAD matching its recorded baseline; inspect it before continuing");
    }
  }

  private async recordMemoryInjection(prepared: string | PreparedMemoryContext, run: WorkflowRun): Promise<void> {
    if (typeof prepared === "string" || this.injectedContexts.has(prepared)) return;
    await prepared.onInjected();
    await this.checkpoint(run, { runId: run.id, goalId: run.goalId, memoryInjection: null });
    this.injectedContexts.add(prepared);
  }

  private pendingMemoryInjection(prepared: string | PreparedMemoryContext, run: WorkflowRun): PendingMemoryInjection | undefined {
    if (typeof prepared === "string" || this.injectedContexts.has(prepared) || !prepared.references.length) return undefined;
    return { entries: prepared.references, specHash: run.specHash, at: new Date().toISOString() };
  }

  private async workspaceFor(goal: GoalRecord, run: WorkflowRun): Promise<ProjectConfig | null> {
    // The run records the Project that owns it once the execution started; a run that was
    // interrupted before that still belongs to the Project of its Goal.
    const scope = run.ownerWorkspaceId ?? goal.workspaceId;
    if (!scope || !this.options.workspaceFor) return null;
    return this.options.workspaceFor(scope);
  }

  async startRun(workspace: ProjectConfig, goal: GoalRecord, run: WorkflowRun): Promise<ExecutionResult> {
    if (!goal.spec) throw new DomainError("INVALID_SPEC", "Cannot execute an unconfirmed goal");
    assertWorkflowBootstrapSpec(goal, goal.spec);
    await this.assertNotStopped(goal, run.id);
    await this.options.workflowGate?.(workspace, goal);
    run.specHash = goal.specHash;
    const command = this.options.command ?? runCommand;
    const gitBase = await requireBaseCommit(workspace.repoPath, workspace.baseBranch, command);
    if (run.baseSha && run.baseSha !== gitBase) {
      throw new DomainError("HEAD_CHANGED", "The bound branch no longer matches the recorded baseline; restore it before retrying");
    }
    if (run.baseBranch && run.baseBranch !== workspace.baseBranch) {
      throw new DomainError("HEAD_CHANGED", "The run delivery branch no longer matches its frozen baseline");
    }
    await this.options.claimExecution?.(workspace);
    run.baseBranch ??= workspace.baseBranch;
    run.ownerWorkspaceId = workspace.scope;
    await this.checkpoint(run, { runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope, stage: "planning" });
    const agentLaunch = await resolveAgentLaunch(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider);
    await this.assertNotStopped(goal, run.id);
    if (workflowBootstrapIncludesBranches(goal)) {
      const intent = this.options.workflowBranchStore
        ? await beginWorkflowBranchReview({ store: this.options.workflowBranchStore, workspace, goal, run, command })
        : null;
      await ensureWorkflowBranches(workspace.repoPath, workspace.baseBranch, command, () => this.assertNotStopped(goal, run.id), intent?.after);
      if (this.options.workflowBranchStore) {
        await completeWorkflowBranchInitialization({ store: this.options.workflowBranchStore, workspace, goal, run, command });
      }
    }
    await this.assertNotStopped(goal, run.id);
    const workspaceHandle = await this.options.paseo.workspaces.create({
      source: { kind: "worktree", cwd: workspace.repoPath, action: "branch-off", baseBranch: workspace.baseBranch, branchName: `goal/${goal.id}`, worktreeSlug: `goal-${goal.id}` },
      metadata: { goalId: goal.id, runId: run.id, specHash: goal.specHash ?? "", ownerWorkspaceId: workspace.scope },
    });
    // The worktree exists now. Record it before the planner starts, so a crash during planning
    // still leaves the recovery a worktree to inspect instead of an orphan directory.
    run.workspaceId = workspaceHandle.id;
    run.worktreePath = workspaceHandle.directory ?? undefined;
    const initialHead = run.worktreePath ? await readHeadCommit(run.worktreePath, command).catch(() => null) : null;
    if (!initialHead || run.baseSha && run.baseSha !== initialHead) {
      await this.checkpoint(run, {
        runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
        executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
        providerLaunch: agentLaunch, stage: "planning",
      });
      throw new DomainError("HEAD_CHANGED", "The created worktree does not match the recorded baseline or has no readable initial HEAD");
    }
    run.baseSha ??= initialHead;
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
      executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
      providerLaunch: agentLaunch, stage: "planning",
    });
    const preparedMemory = await this.options.memoryContext?.(workspace.scope, goal, run) ?? "";
    const memoryContext = typeof preparedMemory === "string" ? preparedMemory : preparedMemory.context;
    run.currentStep = "planning";
    const planner = await this.createPlanner(workspaceHandle, goal, run, agentLaunch, memoryContext, workspace);
    run.agentIds = [planner.id];
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
      executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
      plannerAgentId: planner.id, providerLaunch: agentLaunch, stage: "planning",
      memoryInjection: this.pendingMemoryInjection(preparedMemory, run),
    });
    await this.recordMemoryInjection(preparedMemory, run);
    const planned = await waitForAgentFinish(planner);
    if (planned.status !== "idle") return { status: planned.status === "permission" ? "permission" : "error", workspaceId: workspaceHandle.id, agentId: planner.id, pendingPermissions: [], error: planned.error ?? `Planning ${planned.status}` };
    run.plan = parsePlanningResponse(planned.lastMessage ?? "").steps;
    run.currentStep = "implement";
    const agent = await this.createImplementation(workspaceHandle, goal, run, agentLaunch, memoryContext, "", workspace);
    // The implementation agent is the handle the recovery re-attaches to. The planner stays on the
    // record as the first handle: `resumeRun` continues the last agent, which is the one that
    // may still be running.
    run.agentIds = [...run.agentIds, agent.id];
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
      executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
      plannerAgentId: planner.id, implementationAgentId: agent.id, providerLaunch: agentLaunch, stage: "implementing",
      memoryInjection: this.pendingMemoryInjection(preparedMemory, run),
    });
    await this.recordMemoryInjection(preparedMemory, run);
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  private workflowExecutionContext(workspace: ProjectConfig | null, goal: GoalRecord, run: WorkflowRun): string {
    const context = `Delivery baseline: ${run.baseBranch ?? workspace?.baseBranch ?? "unavailable; inspect the recorded project binding"}. Initial worktree SHA: ${run.baseSha ?? "not recorded"}. Intended isolated branch: goal/${goal.id}. Inspect the actual worktree branch before recording it; preserve the bound delivery baseline.`;
    if (!goal.workflowBootstrap) return context;
    if (!workflowBootstrapIncludesBranches(goal)) {
      return `${context}\nThis is a legacy file-only initialization Goal. Preserve its original confirmed specification and existing files; do not create refs or append new branch conventions. Missing main/dev requires a newly confirmed branch-and-file specification or a new maintenance Goal.`;
    }
    return `${context}\n${goal.rawInput}\nThe host has ensured missing local main/dev before worktree creation. Verify their actual refs, record actual branch purposes and delivery baseline in AGENTS.md, and report conflicts without overwriting existing decisions. Do not recreate or move branches.`;
  }

  private async createPlanner(handle: ExecutionWorkspaceHandle, goal: GoalRecord, run: WorkflowRun, launch: AgentLaunch, memoryContext: string, workspace?: ProjectConfig | null): Promise<PaseoAgentHandle> {
    await this.assertNotStopped(goal);
    const worktreePath = handle.directory ?? run.worktreePath;
    if (!worktreePath) throw new DomainError("EFFECT_UNKNOWN", "Execution worktree path is unavailable; Git identity was not configured");
    await configureAgentCommitIdentity(worktreePath, launch.provider, this.options.command);
    await this.options.beforeAgentLaunch?.(goal);
    const language = await this.options.agentLocale?.();
    await this.assertNotStopped(goal);
    const prompt = `${PROJECT_WORKFLOW_CONTRACT}\n${this.workflowExecutionContext(workspace ?? null, goal, run)}\nCreate an implementation plan for confirmed goal ${goal.id}. Spec: ${JSON.stringify(goal.spec)}. ${memoryContext} Return only JSON {steps:[{id,title,outcome,dependsOn,acceptanceIds,stopCondition}]}. Do not edit code.`;
    return this.launchAgent(handle, goal, run, "planner",
      () => handle.agents.create({ title: `Plan ${goal.id}`, background: true, config: { ...launch }, prompt: withAgentLanguage(prompt, language, "plan") }),
      { runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId, executionWorkspaceId: run.workspaceId, worktreePath: run.worktreePath, providerLaunch: launch, stage: "planning" });
  }

  private async createImplementation(handle: ExecutionWorkspaceHandle, goal: GoalRecord, run: WorkflowRun, launch: AgentLaunch, memoryContext: string, recoveryContext = "", workspace?: ProjectConfig | null): Promise<PaseoAgentHandle> {
    await this.assertNotStopped(goal, run.id);
    const worktreePath = handle.directory ?? run.worktreePath;
    if (!worktreePath) throw new DomainError("EFFECT_UNKNOWN", "Execution worktree path is unavailable; Git identity was not configured");
    await configureAgentCommitIdentity(worktreePath, launch.provider, this.options.command);
    await this.options.beforeAgentLaunch?.(goal, run);
    const language = await this.options.agentLocale?.();
    await this.assertNotStopped(goal, run.id);
    const prompt = `${PROJECT_WORKFLOW_CONTRACT}\n${this.workflowExecutionContext(workspace ?? null, goal, run)}\nImplement only the confirmed goal ${goal.id}, spec hash ${goal.specHash}.\nSpec: ${JSON.stringify(goal.spec)}\nApproved workflow: ${JSON.stringify(run.plan)}\n${recoveryContext}\n${memoryContext}\nAllowed paths: ${goal.boundaries.allowPaths.join(", ") || "repository default"}\nForbidden paths: ${goal.boundaries.forbidPaths.join(", ")}\nDo not weaken acceptance, expand scope, commit secrets, or answer permission requests. Report exact tests run and Not run checks.`;
    return this.launchAgent(handle, goal, run, "implementation",
      () => handle.agents.create({ title: `Goal ${goal.id}`, background: true, config: { ...launch }, prompt: withAgentLanguage(prompt, language, "implement") }),
      { runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId, executionWorkspaceId: run.workspaceId, worktreePath: run.worktreePath, providerLaunch: launch, stage: "implementing" });
  }

  async retryImplementation(workspace: ProjectConfig, goal: GoalRecord, source: WorkflowRun, run: WorkflowRun, failureContext: string, sourceLineage?: WorkflowRun[]): Promise<ExecutionResult> {
    if (source.specHash !== goal.specHash) throw new DomainError("INVALID_SPEC", "The failed attempt was created from another specification");
    await this.assertNotStopped(goal, run.id);
    await this.options.workflowGate?.(workspace, goal);
    const checkpoint = await this.readCheckpoint(source.id);
    if (checkpoint && (checkpoint.goalId !== goal.id
      || checkpoint.ownerWorkspaceId && source.ownerWorkspaceId && checkpoint.ownerWorkspaceId !== source.ownerWorkspaceId)) {
      throw new DomainError("EFFECT_UNKNOWN", "The source checkpoint is not attributable to this Goal and attempt");
    }
    const lineage = sourceLineage ?? [source];
    if (lineage.length === 0 || lineage[0].id !== source.id) {
      throw new DomainError("EFFECT_UNKNOWN", "The retry source lineage does not begin with the direct source attempt");
    }
    let expectedParentId: string | undefined = source.retryOfRunId;
    let lineageOwner = source.ownerWorkspaceId ?? checkpoint?.ownerWorkspaceId ?? goal.workspaceId ?? workspace.scope;
    let lineageWorkspaceId: string | undefined;
    let lineageWorktreePath: string | undefined;
    for (let index = 0; index < lineage.length; index++) {
      const ancestor = lineage[index];
      if (ancestor.goalId !== goal.id || ancestor.specHash !== goal.specHash
        || ancestor.ownerWorkspaceId && lineageOwner && ancestor.ownerWorkspaceId !== lineageOwner
        || index > 0 && ancestor.id !== expectedParentId) {
        throw new DomainError("EFFECT_UNKNOWN", "The retry source lineage has a Goal, specification, owner, or ancestry conflict");
      }
      if (ancestor.ownerWorkspaceId) lineageOwner ??= ancestor.ownerWorkspaceId;
      if (Boolean(ancestor.workspaceId) !== Boolean(ancestor.worktreePath)) {
        throw new DomainError("EFFECT_UNKNOWN", `Retry ancestor ${ancestor.id} has partial worktree handles`);
      }
      if (ancestor.workspaceId && lineageWorkspaceId && ancestor.workspaceId !== lineageWorkspaceId
        || ancestor.worktreePath && lineageWorktreePath && ancestor.worktreePath !== lineageWorktreePath) {
        throw new DomainError("EFFECT_UNKNOWN", "The retry source lineage has conflicting worktree bindings");
      }
      lineageWorkspaceId ??= ancestor.workspaceId;
      lineageWorktreePath ??= ancestor.worktreePath;
      expectedParentId = ancestor.retryOfRunId;
    }
    if (sourceLineage && expectedParentId) {
      throw new DomainError("EFFECT_UNKNOWN", `Retry source lineage is incomplete; missing ancestor ${expectedParentId}`);
    }
    let sourceWorkspaceId = source.workspaceId ?? checkpoint?.executionWorkspaceId;
    let sourceWorktreePath = source.worktreePath ?? checkpoint?.worktreePath;
    let listedWorkspaces: Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"];
    try {
      listedWorkspaces = (await this.options.paseo.workspaces.list()).entries;
    } catch (error) {
      throw new DomainError("EFFECT_UNKNOWN", `Cannot verify the source execution worktree (${error instanceof Error ? error.message : String(error)})`);
    }
    const goalWorkspaces = listedWorkspaces.filter(entry => {
      const metadata = entry.metadata as { goalId?: string } | undefined;
      return metadata?.goalId === goal.id || entry.worktreeSlug === `goal-${goal.id}`;
    });
    const attributable = goalWorkspaces.filter(entry => {
      const metadata = entry.metadata as {
        goalId?: string; runId?: string; originRun?: string; ownerWorkspaceId?: string; specHash?: string;
        executionWorkspaceId?: string; worktreePath?: string;
      } | undefined;
      if (metadata?.goalId !== goal.id) return false;
      if (metadata.ownerWorkspaceId && lineageOwner && metadata.ownerWorkspaceId !== lineageOwner
        || metadata.specHash && metadata.specHash !== goal.specHash) {
        throw new DomainError("EFFECT_UNKNOWN", "The Goal worktree has conflicting owner or specification metadata");
      }
      const metadataRun = metadata.runId ?? metadata.originRun;
      if (metadataRun && !lineage.some(ancestor => ancestor.id === metadataRun)) return false;
      if (metadata.executionWorkspaceId && metadata.executionWorkspaceId !== entry.id
        || metadata.worktreePath && metadata.worktreePath !== entry.workspaceDirectory) {
        throw new DomainError("EFFECT_UNKNOWN", "The Goal worktree metadata conflicts with its resource binding");
      }
      return true;
    });
    const discovered = attributable.filter(entry => {
      const metadata = entry.metadata as { runId?: string; originRun?: string } | undefined;
      const metadataRun = metadata?.runId ?? metadata?.originRun;
      return !metadataRun || lineage.some(ancestor => ancestor.id === metadataRun);
    });
    if (goalWorkspaces.length && !discovered.length) {
      throw new DomainError("EFFECT_UNKNOWN", "A worktree for this Goal exists but is not attributable to the source attempt; inspect it before retrying");
    }
    if (discovered.length > 1) throw new DomainError("EFFECT_UNKNOWN", "More than one execution worktree matches the source run; inspect them before retrying");
    if (discovered.length === 1) {
      sourceWorkspaceId ??= discovered[0].id;
      sourceWorktreePath ??= discovered[0].workspaceDirectory ?? undefined;
    }
    if (!sourceWorkspaceId && !sourceWorktreePath && !checkpoint?.plannerAgentId && !checkpoint?.implementationAgentId && !source.agentIds.length) {
      run.baseSha ??= source.baseSha;
      run.baseBranch ??= source.baseBranch;
      return this.startRun(workspace, goal, run);
    }
    if (!sourceWorkspaceId || !sourceWorktreePath) {
      throw new DomainError("EFFECT_UNKNOWN", "The source run has partial worktree handles; inspect the execution workspace before retrying so it is not branched twice");
    }
    const knownAgentIds = new Set<string>();
    const pendingToClear: Array<{ run: WorkflowRun; kind: "planner" | "implementation"; agentId: string }> = [];
    const confirmedStops = new Map<string, AgentActivity>();
    for (const ancestor of lineage) {
      const ancestorCheckpoint = ancestor.id === source.id ? checkpoint : await this.readCheckpoint(ancestor.id);
      if (ancestorCheckpoint && (ancestorCheckpoint.runId !== ancestor.id || ancestorCheckpoint.goalId !== goal.id
        || ancestorCheckpoint.ownerWorkspaceId && lineageOwner && ancestorCheckpoint.ownerWorkspaceId !== lineageOwner
        || ancestor.ownerWorkspaceId && ancestorCheckpoint.ownerWorkspaceId
          && ancestor.ownerWorkspaceId !== ancestorCheckpoint.ownerWorkspaceId
        || ancestor.workspaceId && ancestorCheckpoint.executionWorkspaceId
          && ancestor.workspaceId !== ancestorCheckpoint.executionWorkspaceId
        || ancestor.worktreePath && ancestorCheckpoint.worktreePath
          && ancestor.worktreePath !== ancestorCheckpoint.worktreePath)) {
        throw new DomainError("EFFECT_UNKNOWN", `The checkpoint for retry ancestor ${ancestor.id} has conflicting ownership or resource bindings`);
      }
      for (const agentId of [
        ...(ancestor.agentIds ?? []),
        ancestorCheckpoint?.plannerAgentId,
        ancestorCheckpoint?.implementationAgentId,
      ]) {
        if (agentId) knownAgentIds.add(agentId);
      }
      if (ancestorCheckpoint?.pendingAgentLaunch) {
        const kind = ancestorCheckpoint.pendingAgentLaunch;
        const identifiedAgentId = kind === "planner"
          ? ancestorCheckpoint.plannerAgentId
          : ancestorCheckpoint.implementationAgentId;
        if (!identifiedAgentId || !ancestorCheckpoint.pendingAgentLaunchReason?.startsWith(`agent:${identifiedAgentId};`)) {
          throw new DomainError("EFFECT_UNKNOWN", `Retry ancestor ${ancestor.id} has an unresolved ${kind} Agent launch without a matching identified session`);
        }
        knownAgentIds.add(identifiedAgentId);
        pendingToClear.push({ run: ancestor, kind, agentId: identifiedAgentId });
      }
    }
    for (const agentId of knownAgentIds) {
      const priorAgent = this.options.paseo.agents.ref(agentId) as PaseoAgentHandle;
      const activity = await this.agentActivity(priorAgent);
      if (activity.kind === "live") {
        throw new DomainError("EFFECT_UNKNOWN", `Source agent ${agentId} may still be writing; wait for it to stop before retrying`);
      }
      if (activity.kind === "unknown") {
        throw new DomainError("EFFECT_UNKNOWN", `Cannot confirm source agent ${agentId} stopped (${activity.reason}); verify it before retrying`);
      }
      confirmedStops.set(agentId, activity);
    }
    for (const pending of pendingToClear) {
      if (confirmedStops.get(pending.agentId)?.kind !== "stopped") {
        throw new DomainError("EFFECT_UNKNOWN", `The pending ${pending.kind} Agent of retry ancestor ${pending.run.id} was not confirmed stopped`);
      }
      await this.checkpoint(pending.run, {
        runId: pending.run.id,
        goalId: goal.id,
        pendingAgentLaunch: null,
        pendingAgentLaunchReason: null,
      });
    }
    if (!knownAgentIds.size) await this.assertInitialWorktreeHead(sourceWorktreePath, source.baseSha ?? run.baseSha);
    const launch = checkpoint?.providerLaunch ?? await resolveAgentLaunch(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider);
    const preparedMemory = await this.options.memoryContext?.(workspace.scope, goal, run) ?? "";
    const memoryContext = typeof preparedMemory === "string" ? preparedMemory : preparedMemory.context;
    run.ownerWorkspaceId = source.ownerWorkspaceId ?? workspace.scope;
    run.workspaceId = sourceWorkspaceId;
    run.worktreePath = sourceWorktreePath;
    run.baseSha = source.baseSha;
    run.specHash = source.specHash;
    run.plan = source.plan;
    run.currentStep = "implement";
    const handle = this.options.paseo.workspaces.ref(sourceWorkspaceId);
    const agent = await this.createImplementation(handle, goal, run, launch, memoryContext, `Prior attempt ${source.id} failed. Preserve all existing work in this worktree and continue from it; do not branch off or reset. Failure evidence and saved context:\n${failureContext}`, workspace);
    run.agentIds = [agent.id];
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId,
      executionWorkspaceId: sourceWorkspaceId, worktreePath: sourceWorktreePath,
      implementationAgentId: agent.id, providerLaunch: launch, stage: "implementing",
      memoryInjection: this.pendingMemoryInjection(preparedMemory, run),
    });
    await this.recordMemoryInjection(preparedMemory, run);
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  private async report(goal: GoalRecord, run: WorkflowRun, agent: PaseoAgentHandle, result: Awaited<ReturnType<PaseoAgentHandle["waitForFinish"]>>): Promise<ExecutionResult> {
    const base = { workspaceId: run.workspaceId ?? agent.id, agentId: agent.id };
    if (result.status === "permission") {
      await this.options.notifier?.({ title: `Goal ${goal.id} needs permission`, body: "The pipeline is blocked. Review the request in Paseo; it was not answered automatically.", goalId: goal.id });
      return { ...base, status: "permission", pendingPermissions: agent.pendingPermissions ?? [] };
    }
    if (result.status === "timeout" || result.status === "error") return { ...base, status: result.status, error: result.error ?? result.status };
    return { ...base, status: "idle", lastMessage: result.lastMessage ?? "", usage: agent.lastUsage ? { inputTokens: agent.lastUsage.inputTokens, outputTokens: agent.lastUsage.outputTokens, costUsd: agent.lastUsage.totalCostUsd } : undefined };
  }

  /**
   * Continues an interrupted run.
   *
   * The stage of the interruption decides what happens. An implementation agent that may still be
   * running is re-attached to. A planner agent is re-attached to as well: it only reads, so
   * continuing from its plan replays nothing. A worktree without any agent plans again in that
   * worktree, and a run that created nothing at all starts over — nothing was written, so
   * nothing can be duplicated.
   */
  async resumeRun(goal: GoalRecord, run: WorkflowRun): Promise<ExecutionResult> {
    const checkpoint = await this.readCheckpoint(run.id);
    if (checkpoint) {
      if (checkpoint.goalId !== goal.id || checkpoint.ownerWorkspaceId && run.ownerWorkspaceId && checkpoint.ownerWorkspaceId !== run.ownerWorkspaceId) {
        throw new DomainError("EFFECT_UNKNOWN", "The execution checkpoint does not belong to this run");
      }
      if (checkpoint.pendingAgentLaunch) {
        throw new DomainError("EFFECT_UNKNOWN", `A ${checkpoint.pendingAgentLaunch} Agent launch was interrupted before it could be reconciled`);
      }
      const workspaceId = run.workspaceId ?? checkpoint.executionWorkspaceId;
      const worktreePath = run.worktreePath ?? checkpoint.worktreePath;
      if (Boolean(workspaceId) !== Boolean(worktreePath)) {
        throw new DomainError("EFFECT_UNKNOWN", "The execution worktree has partial handles; verify its ownership before resuming");
      }
      if (workspaceId || worktreePath) {
        run.workspaceId = workspaceId;
        run.worktreePath = worktreePath;
        run.ownerWorkspaceId ??= checkpoint.ownerWorkspaceId;
        run.agentIds = [...new Set([
          ...(run.agentIds ?? []),
          checkpoint.plannerAgentId,
          checkpoint.implementationAgentId,
        ].filter((id): id is string => Boolean(id)))];
        await this.checkpoint(run, {
          runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId,
          executionWorkspaceId: workspaceId, worktreePath,
        });
      }
    }
    if (Boolean(run.workspaceId) !== Boolean(run.worktreePath)) {
      throw new DomainError("EFFECT_UNKNOWN", "The run has partial worktree handles; verify its ownership before resuming");
    }
    if (checkpoint?.memoryInjection) {
      if (checkpoint.goalId !== goal.id || checkpoint.ownerWorkspaceId !== run.ownerWorkspaceId || !run.ownerWorkspaceId) {
        throw new DomainError("NOT_FOUND", "The pending injection is not owned by this run");
      }
      if (checkpoint.memoryInjection.specHash !== run.specHash) throw new DomainError("STATE_CORRUPT", "The pending injection specification does not match the run");
      if (!this.options.recoverMemoryInjection || (!checkpoint.implementationAgentId && !checkpoint.plannerAgentId)) {
        throw new DomainError("STATE_CORRUPT", "The pending memory injection cannot be reconciled");
      }
      await this.options.recoverMemoryInjection(goal, run, checkpoint.memoryInjection);
      await this.checkpoint(run, { runId: run.id, goalId: goal.id, memoryInjection: null });
    }
    const workspace = await this.workspaceFor(goal, run);
    if (run.worktreePath) {
      let identityProvider = checkpoint?.providerLaunch?.provider;
      if (!identityProvider && workspace) {
        try {
          identityProvider = (await resolveAgentLaunch(
            this.options.paseo,
            workspace.repoPath,
            goal.provider ?? workspace.provider,
          )).provider;
        } catch {
          const configuredProvider = goal.provider ?? workspace.provider;
          identityProvider = configuredProvider === "automatic" ? "recovered-agent" : configuredProvider;
        }
      }
      await configureAgentCommitIdentity(run.worktreePath, identityProvider ?? "recovered-agent", this.options.command);
    }
    if (checkpoint?.implementationAgentId) return this.continueAgent(goal, run, checkpoint.implementationAgentId);
    if (checkpoint?.plannerAgentId) return this.continuePlanner(goal, run, checkpoint.plannerAgentId, checkpoint, workspace);
    // A run that was interrupted before the checkpoint existed still recorded the agents it
    // created. Such a run only ever recorded its implementation agent: the planner of such a
    // run was never written to the record. Re-attaching is the only safe continuation — a
    // second implementation agent would duplicate the work of an agent that may still be
    // running, so the recorded agent is always continued as the implementation.
    const recorded = run.agentIds?.at(-1);
    if (recorded) return this.continueAgent(goal, run, recorded);
    if (run.workspaceId) return this.continueImplementation(goal, run, checkpoint, workspace);
    // The run created nothing before the interruption, so it can start again from the beginning.
    if (!workspace) return { status: "error", workspaceId: "", agentId: "", error: "The owning Project is not available, so the interrupted run cannot be started again." };
    return this.startRun(workspace, goal, run);
  }

  /**
   * Re-attaches to the planner of an interrupted run and continues the implementation.
   *
   * The planner only reads, so continuing from its plan replays nothing: the plan it produced
   * is read back and implemented in the worktree that already exists.
   */
  private async continuePlanner(goal: GoalRecord, run: WorkflowRun, plannerId: string, checkpoint: ExecutionCheckpoint | null, workspace: ProjectConfig | null): Promise<ExecutionResult> {
    if (workspace) await this.options.workflowGate?.(workspace, goal);
    const planner = this.options.paseo.agents.ref(plannerId) as PaseoAgentHandle;
    if (this.stoppedAttempt(run)) {
      const activity = await this.agentActivity(planner);
      if (activity.kind === "unknown") {
        throw new DomainError("EFFECT_UNKNOWN", `The state of the previous planning session cannot be confirmed (${activity.reason}). Verify the execution worktree before continuing.`);
      }
      if (activity.kind === "stopped") {
        // The planner was stopped before it delivered a plan: the worktree is planned again in
        // place, and the code that is already there is kept.
        run.plan = [];
        return this.continueImplementation(goal, run, checkpoint, workspace);
      }
    }
    const planned = await this.wait(planner, goal.id);
    if (planned.status !== "idle") {
      return { status: planned.status === "permission" ? "permission" : "error", workspaceId: run.workspaceId ?? "", agentId: planner.id, pendingPermissions: [], error: planned.error ?? `Planning ${planned.status}` };
    }
    run.plan = parsePlanningResponse(planned.lastMessage ?? "").steps;
    await this.checkpoint(run, { runId: run.id, goalId: goal.id, stage: "implementing" });
    return this.continueImplementation(goal, run, checkpoint, workspace);
  }

  private async continueAgent(goal: GoalRecord, run: WorkflowRun, agentId: string): Promise<ExecutionResult> {
    const agent = this.options.paseo.agents.ref(agentId) as PaseoAgentHandle;
    if (this.stoppedAttempt(run)) {
      const activity = await this.agentActivity(agent);
      if (activity.kind === "live") {
        // The session survived the stop and may still be writing: it is continued, never
        // replaced by a second task in the same worktree.
        const result = await this.wait(agent, goal.id);
        return this.report(goal, run, agent, result);
      }
      if (activity.kind === "unknown") {
        throw new DomainError("EFFECT_UNKNOWN", `The state of the previous agent session cannot be confirmed (${activity.reason}). Verify the execution worktree before continuing.`);
      }
      return this.continueStoppedAttempt(goal, run, agentId);
    }
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  /**
   * Continues a stopped attempt with a new task in the same worktree.
   *
   * The old session is confirmed to be gone, so its terminal answer is not the result of this
   * attempt. The worktree keeps the code the old session wrote, and the run keeps the agents it
   * used: the new task continues the run instead of starting a second one beside it.
   */
  private async continueStoppedAttempt(goal: GoalRecord, run: WorkflowRun, stoppedAgentId: string): Promise<ExecutionResult> {
    if (!run.workspaceId) throw new DomainError("NOT_FOUND", "The interrupted run has no execution worktree");
    const workspace = await this.workspaceFor(goal, run);
    if (workspace) await this.options.workflowGate?.(workspace, goal);
    const checkpoint = await this.readCheckpoint(run.id);
    const launch = checkpoint?.providerLaunch
      ?? (workspace ? await resolveAgentLaunch(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider) : undefined);
    if (!launch) throw new DomainError("INVALID_INPUT", "The interrupted run has no recorded agent launch and its Project is not available");
    const preparedMemory = workspace ? await this.options.memoryContext?.(workspace.scope, goal, run) ?? "" : "";
    const memoryContext = typeof preparedMemory === "string" ? preparedMemory : preparedMemory.context;
    const handle = this.options.paseo.workspaces.ref(run.workspaceId);
    const agent = await this.createImplementation(handle, goal, run, launch, memoryContext,
      `The previous session ${stoppedAgentId} of this run was stopped. Its last answer is not a result of this attempt. Inspect the worktree, keep the code that is already there, and continue the remaining work.`, workspace);
    run.agentIds = [...new Set([...run.agentIds, agent.id])];
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId,
      executionWorkspaceId: run.workspaceId, worktreePath: run.worktreePath,
      implementationAgentId: agent.id, providerLaunch: launch, stage: "implementing",
      memoryInjection: this.pendingMemoryInjection(preparedMemory, run),
    });
    await this.recordMemoryInjection(preparedMemory, run);
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  /**
   * Continues the implementation of a run whose implementation agent never started.
   *
   * The plan is taken from the run when the planner already finished, and planned again in the
   * same worktree when it did not. The worktree is reused, so the changes that are already in it
   * are the ones the implementation continues from.
   */
  private async continueImplementation(goal: GoalRecord, run: WorkflowRun, checkpoint: ExecutionCheckpoint | null, workspace: ProjectConfig | null): Promise<ExecutionResult> {
    if (!run.workspaceId) throw new DomainError("NOT_FOUND", "The interrupted run has no execution worktree");
    if (workspace) await this.options.workflowGate?.(workspace, goal);
    if (!run.agentIds?.length && !checkpoint?.plannerAgentId && !checkpoint?.implementationAgentId) {
      if (!run.worktreePath) throw new DomainError("HEAD_CHANGED", "The unstarted worktree has no recorded directory");
      await this.assertInitialWorktreeHead(run.worktreePath, run.baseSha);
    }
    const handle = this.options.paseo.workspaces.ref(run.workspaceId);
    const launch = checkpoint?.providerLaunch
      ?? (workspace ? await resolveAgentLaunch(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider) : undefined);
    if (!launch) throw new DomainError("INVALID_INPUT", "The interrupted run has no recorded agent launch and its Project is not available");
    const preparedMemory = workspace ? await this.options.memoryContext?.(workspace.scope, goal, run) ?? "" : "";
    const memoryContext = typeof preparedMemory === "string" ? preparedMemory : preparedMemory.context;
    if (!run.plan?.length) {
      run.currentStep = "planning";
      const planner = await this.createPlanner(handle, goal, run, launch, memoryContext, workspace);
      run.agentIds = [...new Set([...run.agentIds, planner.id])];
      await this.checkpoint(run, { runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId, plannerAgentId: planner.id, providerLaunch: launch, stage: "planning", memoryInjection: this.pendingMemoryInjection(preparedMemory, run) });
      await this.recordMemoryInjection(preparedMemory, run);
      const planned = await this.wait(planner, goal.id);
      if (planned.status !== "idle") {
        return { status: planned.status === "permission" ? "permission" : "error", workspaceId: run.workspaceId, agentId: planner.id, pendingPermissions: [], error: planned.error ?? `Planning ${planned.status}` };
      }
      run.plan = parsePlanningResponse(planned.lastMessage ?? "").steps;
    }
    run.currentStep = "implement";
    const agent = await this.createImplementation(handle, goal, run, launch, memoryContext, "", workspace);
    run.agentIds = [...new Set([...run.agentIds, agent.id])];
    await this.checkpoint(run, { runId: run.id, goalId: goal.id, ownerWorkspaceId: run.ownerWorkspaceId, implementationAgentId: agent.id, providerLaunch: launch, stage: "implementing", memoryInjection: this.pendingMemoryInjection(preparedMemory, run) });
    await this.recordMemoryInjection(preparedMemory, run);
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  private async wait(agent: PaseoAgentHandle, goalId: string) {
    if (!this.options.isStopped) return waitForAgentFinish(agent);
    await this.assertNotStopped(goalId);
    let rejectStopped: (error: Error) => void = () => {};
    let stoppedObserved = false;
    let stopHandled = false;
    const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
    const poll = setInterval(() => {
      void this.options.isStopped!(goalId)
        .then((value) => {
          if (value && !stoppedObserved) {
            stoppedObserved = true;
            rejectStopped(new DomainError("INVALID_TRANSITION", "Goal paused, canceled, or rejected"));
          }
        })
        .catch((error) => rejectStopped(error instanceof Error ? error : new Error(String(error))));
    }, 1000);
    try {
      const result = await Promise.race([waitForAgentFinish(agent), stopped]);
      if (!stoppedObserved && await this.options.isStopped(goalId)) stoppedObserved = true;
      if (!stoppedObserved) return result;
      await this.archiveAndConfirmStopped(agent);
      stopHandled = true;
      throw new DomainError("INVALID_TRANSITION", "Goal paused, canceled, or rejected");
    } catch (error) {
      if (stoppedObserved && !stopHandled) {
        await this.archiveAndConfirmStopped(agent);
        stopHandled = true;
        throw new DomainError("INVALID_TRANSITION", "Goal paused, canceled, or rejected");
      }
      throw error;
    } finally { clearInterval(poll); }
  }

  private async archiveAndConfirmStopped(agent: PaseoAgentHandle): Promise<void> {
    try {
      await agent.archive();
    } catch (error) {
      throw new DomainError("EFFECT_UNKNOWN", `Could not confirm the old agent stopped (${error instanceof Error ? error.message : String(error)}); verify the session before starting another task`);
    }
    const activity = await this.agentActivity(agent);
    if (activity.kind !== "stopped") {
      throw new DomainError("EFFECT_UNKNOWN", `The old agent is not confirmed stopped (${activity.kind === "live" ? "it may still be writing" : activity.reason}); verify the session before starting another task`);
    }
  }
}
