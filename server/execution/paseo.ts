import type { PaseoApi, PaseoAgentHandle } from "../paseo-types";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";
type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;
import { parsePlanningResponse } from "../goals/clarification";
import { waitForAgentFinish } from "./wait";
import { resolveAgentLaunch, type AgentLaunch } from "../provider";
import type { ExecutionCheckpoint, ExecutionCheckpointStore, ExecutionCheckpointUpdate } from "./checkpoint";

export type Notifier = (input: { title: string; body: string; goalId: string }) => Promise<void>;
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

export class PaseoExecutor {
  constructor(private options: { paseo: PaseoApi; notifier?: Notifier; command?: CommandRunner; isStopped?: (goalId: string) => Promise<boolean>; memoryContext?: (workspaceId: string) => Promise<string>; checkpoint?: CheckpointHook; workspaceFor?: WorkspaceResolver; beforeAgentLaunch?: (goal: GoalRecord) => Promise<void> }) {}

  private async checkpoint(run: WorkflowRun, update: ExecutionCheckpointUpdate): Promise<void> {
    await this.options.checkpoint?.record(run, update);
  }

  private async readCheckpoint(runId: string): Promise<ExecutionCheckpoint | null> {
    return (await this.options.checkpoint?.get(runId)) ?? null;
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
    const command = this.options.command ?? runCommand;
    const gitBase = await command(["git", "rev-parse", workspace.baseBranch], { cwd: workspace.repoPath });
    if (gitBase.exitCode === 0) run.baseSha = gitBase.stdout.trim();
    run.ownerWorkspaceId = workspace.scope;
    const agentLaunch = await resolveAgentLaunch(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider);
    const workspaceHandle = await this.options.paseo.workspaces.create({
      source: { kind: "worktree", cwd: workspace.repoPath, action: "branch-off", baseBranch: workspace.baseBranch, branchName: `goal/${goal.id}`, worktreeSlug: `goal-${goal.id}` },
      metadata: { goalId: goal.id, runId: run.id, specHash: goal.specHash ?? "", ownerWorkspaceId: workspace.scope },
    });
    const memoryContext = await this.options.memoryContext?.(workspace.scope) ?? "";
    // The worktree exists now. Record it before the planner starts, so a crash during planning
    // still leaves the recovery a worktree to inspect instead of an orphan directory.
    run.workspaceId = workspaceHandle.id;
    run.worktreePath = workspaceHandle.directory ?? undefined;
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
      executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
      providerLaunch: agentLaunch, stage: "planning",
    });
    const planner = await this.createPlanner(workspaceHandle, goal, agentLaunch, memoryContext);
    run.agentIds = [planner.id];
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
      executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
      plannerAgentId: planner.id, providerLaunch: agentLaunch, stage: "planning",
    });
    const planned = await waitForAgentFinish(planner);
    if (planned.status !== "idle") return { status: planned.status === "permission" ? "permission" : "error", workspaceId: workspaceHandle.id, agentId: planner.id, pendingPermissions: [], error: planned.error ?? `Planning ${planned.status}` };
    run.plan = parsePlanningResponse(planned.lastMessage ?? "").steps;
    const agent = await this.createImplementation(workspaceHandle, goal, run, agentLaunch, memoryContext);
    // The implementation agent is the handle the recovery re-attaches to. The planner stays on the
    // record as the first handle: `resumeRun` continues the last agent, which is the one that
    // may still be running.
    run.agentIds = [...run.agentIds, agent.id];
    await this.checkpoint(run, {
      runId: run.id, goalId: goal.id, ownerWorkspaceId: workspace.scope,
      executionWorkspaceId: workspaceHandle.id, worktreePath: run.worktreePath,
      plannerAgentId: planner.id, implementationAgentId: agent.id, providerLaunch: agentLaunch, stage: "implementing",
    });
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  private async createPlanner(handle: ExecutionWorkspaceHandle, goal: GoalRecord, launch: AgentLaunch, memoryContext: string): Promise<PaseoAgentHandle> {
    await this.options.beforeAgentLaunch?.(goal);
    return handle.agents.create({ title: `Plan ${goal.id}`, background: true, config: { ...launch }, prompt: `Create an implementation plan for confirmed goal ${goal.id}. Spec: ${JSON.stringify(goal.spec)}. ${memoryContext} Return only JSON {steps:[{id,title,outcome,dependsOn,acceptanceIds,stopCondition}]}. Do not edit code.` });
  }

  private async createImplementation(handle: ExecutionWorkspaceHandle, goal: GoalRecord, run: WorkflowRun, launch: AgentLaunch, memoryContext: string): Promise<PaseoAgentHandle> {
    await this.options.beforeAgentLaunch?.(goal);
    const prompt = `Implement only the confirmed goal ${goal.id}, spec hash ${goal.specHash}.\nRead AGENTS.md, LESSONS.md, docs/code-standards.md and the acceptance contract before editing.\nSpec: ${JSON.stringify(goal.spec)}\nApproved workflow: ${JSON.stringify(run.plan)}\n${memoryContext}\nAllowed paths: ${goal.boundaries.allowPaths.join(", ") || "repository default"}\nForbidden paths: ${goal.boundaries.forbidPaths.join(", ")}\nDo not weaken acceptance, expand scope, commit secrets, or answer permission requests. Report exact tests run and Not run checks.`;
    return handle.agents.create({ title: `Goal ${goal.id}`, background: true, config: { ...launch }, prompt });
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
    const workspace = await this.workspaceFor(goal, run);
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
    const planner = this.options.paseo.agents.ref(plannerId) as PaseoAgentHandle;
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
    const handle = this.options.paseo.workspaces.ref(run.workspaceId);
    const launch = checkpoint?.providerLaunch
      ?? (workspace ? await resolveAgentLaunch(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider) : undefined);
    if (!launch) throw new DomainError("INVALID_INPUT", "The interrupted run has no recorded agent launch and its Project is not available");
    const memoryContext = workspace ? await this.options.memoryContext?.(workspace.scope) ?? "" : "";
    if (!run.plan?.length) {
      const planner = await this.createPlanner(handle, goal, launch, memoryContext);
      run.agentIds = [...new Set([...run.agentIds, planner.id])];
      await this.checkpoint(run, { runId: run.id, goalId: goal.id, plannerAgentId: planner.id, providerLaunch: launch, stage: "planning" });
      const planned = await this.wait(planner, goal.id);
      if (planned.status !== "idle") {
        return { status: planned.status === "permission" ? "permission" : "error", workspaceId: run.workspaceId, agentId: planner.id, pendingPermissions: [], error: planned.error ?? `Planning ${planned.status}` };
      }
      run.plan = parsePlanningResponse(planned.lastMessage ?? "").steps;
    }
    const agent = await this.createImplementation(handle, goal, run, launch, memoryContext);
    run.agentIds = [...new Set([...run.agentIds, agent.id])];
    await this.checkpoint(run, { runId: run.id, goalId: goal.id, implementationAgentId: agent.id, providerLaunch: launch, stage: "implementing" });
    const result = await this.wait(agent, goal.id);
    return this.report(goal, run, agent, result);
  }

  private async wait(agent: PaseoAgentHandle, goalId: string) {
    if (!this.options.isStopped) return waitForAgentFinish(agent);
    let rejectStopped: (error: Error) => void = () => {};
    const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
    const poll = setInterval(() => {
      void this.options.isStopped!(goalId).then((value) => { if (value) rejectStopped(new DomainError("INVALID_TRANSITION", "Goal paused or canceled")); }).catch(() => {});
    }, 1000);
    try {
      return await Promise.race([waitForAgentFinish(agent), stopped]);
    } catch (error) {
      await agent.archive().catch(() => {});
      throw error;
    } finally { clearInterval(poll); }
  }
}
