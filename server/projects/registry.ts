import { createHash } from "node:crypto";
import type { ResolvedProject } from "./resolver";
import { workspaceStateKey } from "../workspaces/key";
import { StateStore } from "../state/store";
import { stableStringify } from "../host-settings";
import { DomainError } from "../errors";
import type { GoalRecord, WorkflowRun } from "../../shared/model";
import type { ExecutionCheckpoint } from "../execution/checkpoint";
import { readBaseCommit } from "./base-branch";
import {
  ProjectConfigSchema,
  ProjectSettingsPatchSchema,
  ProjectSettingsSchema,
  parseProjectScope,
  projectScope,
  type ProjectConfig,
  type ProjectDefaults,
  type ProjectSettings,
  type ProjectSettingsPatch,
  type ProjectSummary,
} from "../../shared/project";

export type ProjectSelection = {
  project: ProjectSummary;
  config: ProjectConfig;
  revision: string;
};

/** The slice of the resolver the registry depends on; kept narrow for testability. */
export interface ProjectResolverLike {
  resolve(scope: string): Promise<ResolvedProject>;
}

export interface ProjectRegistryOptions {
  store: StateStore;
  resolver: ProjectResolverLike;
  /** Host-level defaults applied when a Project is bound for the first time. */
  defaults: ProjectDefaults;
  clock?: () => string;
}

/**
 * Persisted Project configuration lives in its own collection.
 *
 * The Workspace-era collection (`workspace-configs`) is read-only input for the Project-scope
 * migration; nothing writes to it any more.
 */
const CONFIG_COLLECTION = "project-configs";

/** Reason shown when the host's project root no longer matches the bound root. */
export const PROJECT_ROOT_CHANGED_REASON = "Project directory changed since it was bound; new work is paused until an operator re-binds it.";

/** Drops identity and binding fields, keeping only the editable Project policy. */
function settingsFrom(config: ProjectConfig): ProjectSettings {
  const {
    schemaVersion: _schemaVersion, scope: _scope, projectId: _projectId, repoPath: _repoPath,
    baseBranch: _baseBranch, bindingVersion: _bindingVersion, boundAt: _boundAt,
    lastSeenAt: _lastSeenAt, conflictReason: _conflictReason, ...policy
  } = config;
  return ProjectSettingsSchema.parse(policy);
}

/**
 * Revision of the operational config fields only. `lastSeenAt` is excluded so a bare touch
 * (re-selecting an already-bound Project) leaves the revision stable.
 *
 * Serialization is `stableStringify`, not `JSON.stringify`: the revision is an optimistic lock, so
 * it must depend on the config's values and nothing else.
 */
export function projectConfigRevision(config: ProjectConfig): string {
  const { lastSeenAt: _lastSeenAt, ...operational } = config;
  return createHash("sha256").update(stableStringify(operational)).digest("hex");
}

export class ProjectRegistry {
  private store: StateStore;
  private resolver: ProjectResolverLike;
  private defaults: ProjectDefaults;
  private clock: () => string;

  constructor(options: ProjectRegistryOptions) {
    this.store = options.store;
    this.resolver = options.resolver;
    this.defaults = options.defaults;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * Validates the Project through the resolver, creates a version-3 config from Host defaults on
   * first bind, and returns a revision of the operational fields.
   *
 * The bound root and base branch are *frozen* after the first bind. The host's project registry is
   authoritative for where a Project lives, but rewriting the bound root would silently move the
 * execution baseline of Goals that were already confirmed against it, so a changed root pauses
   new work and states the reason instead.
   */
  async select(scope: string): Promise<ProjectSelection> {
    const projectId = parseProjectScope(scope);
    if (!projectId) throw new DomainError("INVALID_INPUT", "Select a project before using project-scoped data");
    const canonical = projectScope(projectId);
    const resolved = await this.resolver.resolve(canonical);
    const key = workspaceStateKey(canonical);
    for (;;) {
      const existing = await this.store.read<ProjectConfig>(CONFIG_COLLECTION, key);
      let config: ProjectConfig;
      if (existing) {
        config = await this.repairUnstartedBinding(this.refreshBinding(existing, resolved), resolved);
      } else {
        if (resolved.summary.status === "missing") throw new DomainError("NOT_FOUND", `Unknown project: ${projectId}`);
        if (!resolved.repoPath) throw new DomainError("INVALID_INPUT", `Project directory is not accessible: ${projectId}`);
        config = this.buildConfig(resolved);
      }
      config = { ...config, lastSeenAt: this.clock() };
      const unchanged = existing ? stableStringify(existing) : null;
      const won = await this.store.compareAndSwap<ProjectConfig>(
        CONFIG_COLLECTION,
        key,
        (current) => (existing ? current !== null && stableStringify(current) === unchanged : current === null),
        config,
      );
      if (!won) continue;
      return {
        project: {
          ...resolved.summary,
          configured: true,
          paused: config.paused || config.conflictReason !== null,
          available: resolved.summary.available && config.conflictReason === null,
          unavailableReason: config.conflictReason ?? resolved.summary.unavailableReason,
        },
        config,
        revision: projectConfigRevision(config),
      };
    }
  }

  async get(scope: string): Promise<ProjectConfig | null> {
    const projectId = parseProjectScope(scope);
    if (!projectId) return null;
    return this.store.read<ProjectConfig>(CONFIG_COLLECTION, workspaceStateKey(projectScope(projectId)));
  }

  async prepareExecution(scope: string, resolved: ResolvedProject): Promise<ProjectConfig> {
    const projectId = parseProjectScope(scope);
    if (!projectId) throw new DomainError("INVALID_INPUT", "Select a project before starting execution");
    const canonical = projectScope(projectId);
    const key = workspaceStateKey(canonical);
    for (;;) {
      const existing = await this.get(canonical);
      if (!existing) throw new DomainError("NOT_FOUND", `Unknown project: ${canonical}`);
      const repaired = await this.repairUnstartedBinding(existing, resolved);
      if (repaired === existing) return existing;
      const won = await this.store.compareAndSwap<ProjectConfig>(CONFIG_COLLECTION, key,
        current => current !== null && stableStringify(current) === stableStringify(existing), repaired);
      if (won) return repaired;
    }
  }

  async claimExecution(workspace: ProjectConfig): Promise<void> {
    const key = workspaceStateKey(workspace.scope);
    for (;;) {
      const existing = await this.get(workspace.scope);
      if (!existing || existing.paused || existing.conflictReason
        || existing.repoPath !== workspace.repoPath || existing.baseBranch !== workspace.baseBranch
        || existing.bindingVersion !== workspace.bindingVersion) {
        throw new DomainError("GOAL_CHANGED", "Project binding changed before execution could claim its baseline");
      }
      if (existing.executionBaselineLocked) return;
      const won = await this.store.compareAndSwap<ProjectConfig>(CONFIG_COLLECTION, key,
        current => current !== null && stableStringify(current) === stableStringify(existing),
        { ...existing, executionBaselineLocked: true });
      if (won) return;
    }
  }

  private async repairUnstartedBinding(existing: ProjectConfig, resolved: ResolvedProject): Promise<ProjectConfig> {
    if (existing.executionBaselineLocked || existing.paused || existing.conflictReason
      || existing.baseBranch === resolved.baseBranch) return existing;
    if (resolved.summary.scope !== existing.scope || !resolved.summary.available
      || resolved.repoPath !== existing.repoPath || resolved.projectKind !== "git") return existing;
    if (await readBaseCommit(existing.repoPath, existing.baseBranch).catch(() => null)) return existing;
    const branch = resolved.baseBranch;
    if (!await readBaseCommit(existing.repoPath, branch).catch(() => null)) return existing;
    const goals = new Set((await this.store.list<GoalRecord>("goals"))
      .filter(goal => goal.workspaceId === existing.scope).map(goal => goal.id));
    const runs = await this.store.list<WorkflowRun>("runs");
    if (runs.some(run => (run.ownerWorkspaceId === existing.scope || goals.has(run.goalId))
      && (run.baseSha || run.workspaceId || run.worktreePath || run.agentIds?.length))) return existing;
    const checkpoints = await this.store.list<ExecutionCheckpoint>("execution-checkpoints");
    if (checkpoints.some(checkpoint => (checkpoint.ownerWorkspaceId === existing.scope || goals.has(checkpoint.goalId))
      && (checkpoint.executionWorkspaceId || checkpoint.worktreePath || checkpoint.plannerAgentId
        || checkpoint.implementationAgentId || checkpoint.pendingAgentLaunch))) return existing;
    return { ...existing, kind: "git", baseBranch: branch, bindingVersion: existing.bindingVersion + 1 };
  }

  /**
   * Reads the editable Project settings with the current optimistic revision. Unknown Projects
   * fail as NOT_FOUND. Identity and binding fields are excluded from the values; the revision
   * covers them so any concurrent binding refresh also invalidates a stale draft.
   */
  async readSettings(scope: string): Promise<{ revision: string; values: ProjectSettings }> {
    const config = await this.get(scope);
    if (!config) throw new DomainError("NOT_FOUND", `Unknown project: ${scope}`);
    return { revision: projectConfigRevision(config), values: settingsFrom(config) };
  }

  /**
   * Saves editable Project policy with optimistic revision checking. Identity and binding fields
   * are never client-writable: the persisted binding is preserved verbatim and the partial policy
   * patch is merged over it before full validation. A stale revision fails as INVALID_INPUT so the
   * client reloads instead of silently overwriting a concurrent change.
 */
  async saveSettings(input: { workspaceId: string; revision: string; values: ProjectSettingsPatch }): Promise<{ revision: string; values: ProjectSettings }> {
    const config = await this.get(input.workspaceId);
    if (!config) throw new DomainError("NOT_FOUND", `Unknown project: ${input.workspaceId}`);
    const expected = projectConfigRevision(config);
    if (input.revision !== expected) throw new DomainError("INVALID_INPUT", "Settings changed elsewhere; reload before saving");
    const patch = ProjectSettingsPatchSchema.parse(input.values);
    const values = ProjectSettingsSchema.parse({
      ...config,
      ...patch,
      ...(patch.rsiPolicy ? { rsiPolicy: { ...config.rsiPolicy, ...patch.rsiPolicy } } : {}),
    });
    const resolvesConflict = patch.paused === false && config.conflictReason?.startsWith("Conflicting configurations");
    const next = ProjectConfigSchema.parse({
      ...config,
      ...values,
      ...(resolvesConflict ? { conflictReason: null } : {}),
    });
    const won = await this.store.compareAndSwap<ProjectConfig>(
      CONFIG_COLLECTION,
      workspaceStateKey(projectScope(parseProjectScope(input.workspaceId) ?? input.workspaceId)),
      (current) => current !== null && projectConfigRevision(current) === input.revision,
      next,
    );
    if (!won) throw new DomainError("INVALID_INPUT", "Settings changed elsewhere; reload before saving");
    return { revision: projectConfigRevision(next), values };
  }

  async list(): Promise<ProjectConfig[]> {
    return this.store.list<ProjectConfig>(CONFIG_COLLECTION);
  }

  /**
   * Keeps the bound root and base branch exactly as they were first bound.
   *
   * A moved project directory is a real change the operator has to acknowledge, so the config is
   * marked unavailable with an explicit reason rather than repointed at the new path behind the
   * operator's back.
   */
  private refreshBinding(existing: ProjectConfig, resolved: ResolvedProject): ProjectConfig {
    if (!resolved.repoPath) return existing;
    if (resolved.repoPath !== existing.repoPath) {
      return { ...existing, conflictReason: existing.conflictReason ?? PROJECT_ROOT_CHANGED_REASON };
    }
    return existing;
  }

  /**
   * Builds a version-3 config from Host defaults. Identity and binding fields come only from the
   * resolved host Project; `repoPath` is the host project root and is never client-supplied.
   */
  private buildConfig(resolved: ResolvedProject): ProjectConfig {
    const now = this.clock();
    return ProjectConfigSchema.parse({
      schemaVersion: 3,
      scope: resolved.summary.scope,
      projectId: resolved.summary.projectId,
      repoPath: resolved.repoPath,
        kind: resolved.projectKind,
      baseBranch: resolved.baseBranch,
      bindingVersion: 1,
      boundAt: now,
      lastSeenAt: now,
      provider: this.defaults.provider,
      verificationProfile: this.defaults.verificationProfile,
      automationMode: this.defaults.automationMode,
      nightlyTime: this.defaults.nightlyTime,
      timezone: this.defaults.timezone,
      vetoWindowMinutes: this.defaults.vetoWindowMinutes,
      mergeMethod: this.defaults.mergeMethod,
      rsiCooldownMinutes: this.defaults.rsiCooldownMinutes,
      rsiPolicy: this.defaults.rsiPolicy,
      paused: false,
      conflictReason: null,
    });
  }
}
