import { createHash } from "node:crypto";
import type { ResolvedWorkspace } from "./resolver";
import { workspaceStateKey } from "./key";
import { StateStore } from "../state/store";
import { stableStringify } from "../host-settings";
import { DomainError } from "../errors";
import { WorkspaceConfigSchema, WorkspaceSettingsPatchSchema, WorkspaceSettingsSchema, type WorkspaceConfig, type WorkspaceDefaults, type WorkspaceSettings, type WorkspaceSettingsPatch, type WorkspaceSummary } from "../../shared/workspace";

export type WorkspaceSelection = {
  workspace: WorkspaceSummary;
  config: WorkspaceConfig;
  revision: string;
};

/** The slice of the resolver the registry depends on; kept narrow so the registry is testable. */
export interface WorkspaceResolverLike {
  resolve(workspaceId: string): Promise<ResolvedWorkspace>;
}

export interface WorkspaceRegistryOptions {
  store: StateStore;
  resolver: WorkspaceResolverLike;
  /** Host-level defaults applied when a Workspace is bound for the first time. */
  defaults: WorkspaceDefaults;
  clock?: () => string;
}

const CONFIG_COLLECTION = "workspace-configs";

/** Drops identity and binding fields, keeping only the editable Workspace policy. */
function settingsFrom(config: WorkspaceConfig): WorkspaceSettings {
  const {
    schemaVersion: _schemaVersion, workspaceId: _workspaceId, paseoProjectId: _paseoProjectId,
    repoPath: _repoPath, baseBranch: _baseBranch, bindingVersion: _bindingVersion,
    boundAt: _boundAt, lastSeenAt: _lastSeenAt, ...policy
  } = config;
  return WorkspaceSettingsSchema.parse(policy);
}

/**
 * Revision of the operational config fields only. `lastSeenAt` is excluded so a bare touch
 * (re-selecting an already-bound Workspace) leaves the revision stable.
 *
 * Serialization is `stableStringify`, not `JSON.stringify`: the revision is an optimistic lock, so
 * it must depend on the config's *values* and nothing else. Plain `JSON.stringify` also encodes key
 * insertion order, so a config whose keys were rebuilt in a different order — a schema-field
 * reorder, a spread that re-created the object, a differently-ordered writer — would hash
 * differently while describing identical policy, and reject a client's genuinely current draft as
 * stale. (Same reason, and the same helper, as the Host settings revision.)
 */
export function workspaceConfigRevision(config: WorkspaceConfig): string {
  const { lastSeenAt: _lastSeenAt, ...operational } = config;
  return createHash("sha256").update(stableStringify(operational)).digest("hex");
}

export class WorkspaceRegistry {
  private store: StateStore;
  private resolver: WorkspaceResolverLike;
  private defaults: WorkspaceDefaults;
  private clock: () => string;

  constructor(options: WorkspaceRegistryOptions) {
    this.store = options.store;
    this.resolver = options.resolver;
    this.defaults = options.defaults;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * Validates the Workspace through the resolver, creates a version-2 config from Host defaults on
   * first bind, touches `lastSeenAt`, and returns a revision of the operational fields. Unknown
   * (never-bound, not in Paseo) Workspaces are rejected with NOT_FOUND; background Workspaces are
   * rejected by the resolver with INVALID_INPUT; archived/inaccessible Workspaces keep their
   * persisted config so history remains readable while `available` stays false.
   */
  async select(workspaceId: string): Promise<WorkspaceSelection> {
    const resolved = await this.resolver.resolve(workspaceId);
    const key = workspaceStateKey(workspaceId);
    for (;;) {
      const existing = await this.store.read<WorkspaceConfig>(CONFIG_COLLECTION, key);
      let config: WorkspaceConfig;
      if (existing) {
        config = this.refreshBinding(existing, resolved);
      } else {
        if (resolved.summary.status === "missing") throw new DomainError("NOT_FOUND", `Unknown workspace: ${workspaceId}`);
        if (!resolved.repoPath) throw new DomainError("INVALID_INPUT", `Workspace directory is not accessible: ${workspaceId}`);
        config = this.buildConfig(resolved);
      }
      config = { ...config, lastSeenAt: this.clock() };
      // The binding refresh is a read-modify-write too. Compare the complete record we based this
      // refresh on so a concurrent settings save (or another select) forces a retry instead of
      // having its policy/lastSeenAt overwritten by our stale snapshot.
      const unchanged = existing
        ? stableStringify(existing)
        : null;
      const won = await this.store.compareAndSwap<WorkspaceConfig>(
        CONFIG_COLLECTION,
        key,
        (current) => existing
          ? current !== null && stableStringify(current) === unchanged
          : current === null,
        config,
      );
      if (!won) continue;
      return {
        workspace: { ...resolved.summary, configured: true, paused: config.paused },
        config,
        revision: workspaceConfigRevision(config),
      };
    }
  }

  async get(workspaceId: string): Promise<WorkspaceConfig | null> {
    return this.store.read<WorkspaceConfig>(CONFIG_COLLECTION, workspaceStateKey(workspaceId));
  }

  /**
   * Reads the editable Workspace settings with the current optimistic revision. Unknown
   * Workspaces fail as NOT_FOUND. Identity and binding fields are excluded from the values;
   * the revision covers them (only `lastSeenAt` is excluded) so any concurrent binding refresh
   * also invalidates a stale draft.
   */
  async readSettings(workspaceId: string): Promise<{ revision: string; values: WorkspaceSettings }> {
    const config = await this.get(workspaceId);
    if (!config) throw new DomainError("NOT_FOUND", `Unknown workspace: ${workspaceId}`);
    return { revision: workspaceConfigRevision(config), values: settingsFrom(config) };
  }

  /**
   * Saves editable Workspace policy with optimistic revision checking. Identity and binding
   * fields are never client-writable: the persisted binding is preserved verbatim and the partial
   * policy patch is merged over it before full validation. A stale revision fails as INVALID_INPUT
   * so the client reloads instead of silently overwriting a concurrent change.
   */
  async saveSettings(input: { workspaceId: string; revision: string; values: WorkspaceSettingsPatch }): Promise<{ revision: string; values: WorkspaceSettings }> {
    const config = await this.get(input.workspaceId);
    if (!config) throw new DomainError("NOT_FOUND", `Unknown workspace: ${input.workspaceId}`);
    const expected = workspaceConfigRevision(config);
    if (input.revision !== expected) throw new DomainError("INVALID_INPUT", "Settings changed elsewhere; reload before saving");
    const patch = WorkspaceSettingsPatchSchema.parse(input.values);
    // Validate only after merging: parsing a partial patch with the full settings schema would
    // materialize defaults for every omitted field and silently reset the operator's policy.
    const values = WorkspaceSettingsSchema.parse({
      ...config,
      ...patch,
      ...(patch.rsiPolicy ? { rsiPolicy: { ...config.rsiPolicy, ...patch.rsiPolicy } } : {}),
    });
    const next = WorkspaceConfigSchema.parse({ ...config, ...values });
    const won = await this.store.compareAndSwap<WorkspaceConfig>(
      CONFIG_COLLECTION,
      workspaceStateKey(input.workspaceId),
      (current) => current !== null && workspaceConfigRevision(current) === input.revision,
      next,
    );
    if (!won) throw new DomainError("INVALID_INPUT", "Settings changed elsewhere; reload before saving");
    return { revision: workspaceConfigRevision(next), values };
  }

  async list(): Promise<WorkspaceConfig[]> {
    return this.store.list<WorkspaceConfig>(CONFIG_COLLECTION);
  }

  /**
   * Re-syncs the Paseo-derived binding fields (`paseoProjectId`, `repoPath`, `baseBranch`) from a
   * freshly resolved Workspace so a moved directory or changed branch is reflected in the persisted
   * config (and therefore in the revision). Existing Workspace policy overrides — `paused`,
   * automation, provider, RSI policy, etc. — are preserved untouched. When Paseo reports no
   * directory (missing or inaccessible), the persisted binding is kept verbatim so history is never
   * overwritten with an empty path.
   */
  private refreshBinding(existing: WorkspaceConfig, resolved: ResolvedWorkspace): WorkspaceConfig {
    if (!resolved.repoPath) return existing;
    return {
      ...existing,
      paseoProjectId: resolved.summary.paseoProjectId,
      repoPath: resolved.repoPath,
      baseBranch: resolved.baseBranch,
    };
  }

  /**
   * Builds a version-2 config from Host defaults. Identity and binding fields come only from the
   * resolved Paseo Workspace; `repoPath` is the resolved directory and is never client-supplied.
   * The defaults object is never mutated in place.
   */
  private buildConfig(resolved: ResolvedWorkspace): WorkspaceConfig {
    const now = this.clock();
    return WorkspaceConfigSchema.parse({
      schemaVersion: 2,
      workspaceId: resolved.summary.workspaceId,
      paseoProjectId: resolved.summary.paseoProjectId,
      repoPath: resolved.repoPath,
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
    });
  }
}
