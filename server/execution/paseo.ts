import type { PaseoApi, PaseoAgentHandle } from "../paseo-types";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";
type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;
import { parsePlanningResponse } from "../goals/clarification";
import { waitForAgentFinish } from "./wait";
import { resolveAgentChoice } from "../provider";

export type Notifier = (input: { title: string; body: string; goalId: string }) => Promise<void>;
export type ExecutionResult =
  | { status: "idle"; workspaceId: string; agentId: string; headSha?: string; lastMessage: string; usage?: WorkflowRun["usage"] }
  | { status: "permission"; workspaceId: string; agentId: string; pendingPermissions: unknown[] }
  | { status: "error" | "timeout"; workspaceId: string; agentId: string; error: string };

export class PaseoExecutor {
  constructor(private options: { paseo: PaseoApi; notifier?: Notifier; command?: CommandRunner; isStopped?: (goalId: string) => Promise<boolean>; memoryContext?: (workspaceId: string) => Promise<string> }) {}

  async startRun(workspace: ProjectConfig, goal: GoalRecord, run: WorkflowRun): Promise<ExecutionResult> {
    if (!goal.spec) throw new DomainError("INVALID_SPEC", "Cannot execute an unconfirmed goal");
    const command = this.options.command ?? runCommand;
    const gitBase = await command(["git", "rev-parse", workspace.baseBranch], { cwd: workspace.repoPath });
    if (gitBase.exitCode === 0) run.baseSha = gitBase.stdout.trim();
    run.ownerWorkspaceId = workspace.scope;
    const agentProvider = await resolveAgentChoice(this.options.paseo, workspace.repoPath, goal.provider ?? workspace.provider);
    const workspaceHandle = await this.options.paseo.workspaces.create({
      source: { kind: "worktree", cwd: workspace.repoPath, action: "branch-off", baseBranch: workspace.baseBranch, branchName: `goal/${goal.id}`, worktreeSlug: `goal-${goal.id}` },
      metadata: { goalId: goal.id, runId: run.id, specHash: goal.specHash ?? "", ownerWorkspaceId: workspace.scope },
    });
    const memoryContext = await this.options.memoryContext?.(workspace.scope) ?? "";
    const planner = await workspaceHandle.agents.create({ title: `Plan ${goal.id}`, background: true, config: { provider: agentProvider }, prompt: `Create an implementation plan for confirmed goal ${goal.id}. Spec: ${JSON.stringify(goal.spec)}. ${memoryContext} Return only JSON {steps:[{id,title,outcome,dependsOn,acceptanceIds,stopCondition}]}. Do not edit code.` });
    const planned = await waitForAgentFinish(planner);
    if (planned.status !== "idle") return { status: planned.status === "permission" ? "permission" : "error", workspaceId: workspaceHandle.id, agentId: planner.id, pendingPermissions: [], error: planned.error ?? `Planning ${planned.status}` };
    run.plan = parsePlanningResponse(planned.lastMessage ?? "").steps;
    const prompt = `Implement only the confirmed goal ${goal.id}, spec hash ${goal.specHash}.\nRead AGENTS.md, LESSONS.md, docs/code-standards.md and the acceptance contract before editing.\nSpec: ${JSON.stringify(goal.spec)}\nApproved workflow: ${JSON.stringify(run.plan)}\n${memoryContext}\nAllowed paths: ${goal.boundaries.allowPaths.join(", ") || "repository default"}\nForbidden paths: ${goal.boundaries.forbidPaths.join(", ")}\nDo not weaken acceptance, expand scope, commit secrets, or answer permission requests. Report exact tests run and Not run checks.`;
    const agent = await workspaceHandle.agents.create({ title: `Goal ${goal.id}`, background: true, config: { provider: agentProvider }, prompt });
    run.workspaceId = workspaceHandle.id;
    run.agentIds = [agent.id];
    run.worktreePath = workspaceHandle.directory ?? undefined;
    const result = await this.wait(agent, goal.id);    const base = { workspaceId: workspaceHandle.id, agentId: agent.id };
    if (result.status === "permission") {
      await this.options.notifier?.({ title: `Goal ${goal.id} needs permission`, body: "The pipeline is blocked. Review the request in Paseo; it was not answered automatically.", goalId: goal.id });
      return { ...base, status: "permission", pendingPermissions: agent.pendingPermissions ?? [] };
    }
    if (result.status === "timeout" || result.status === "error") return { ...base, status: result.status, error: result.error ?? result.status };
    return { ...base, status: "idle", lastMessage: result.lastMessage ?? "", usage: agent.lastUsage ? { inputTokens: agent.lastUsage.inputTokens, outputTokens: agent.lastUsage.outputTokens, costUsd: agent.lastUsage.totalCostUsd } : undefined };
  }

  async resumeRun(goal: GoalRecord, run: WorkflowRun): Promise<ExecutionResult> {
    const agentId = run.agentIds.at(-1);
    if (!agentId || !run.workspaceId) throw new DomainError("NOT_FOUND", "No existing agent to resume");
    const agent = this.options.paseo.agents.ref(agentId);
    const result = await this.wait(agent as PaseoAgentHandle, goal.id);
    const base = { workspaceId: run.workspaceId, agentId };
    if (result.status === "permission") return { ...base, status: "permission", pendingPermissions: agent.pendingPermissions ?? [] };
    if (result.status !== "idle") return { ...base, status: result.status, error: result.error ?? result.status };
    return { ...base, status: "idle", lastMessage: result.lastMessage ?? "", usage: agent.lastUsage ? { inputTokens: agent.lastUsage.inputTokens, outputTokens: agent.lastUsage.outputTokens, costUsd: agent.lastUsage.totalCostUsd } : undefined };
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
