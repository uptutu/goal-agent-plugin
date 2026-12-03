import { z } from "zod";
import { RsiPolicyPatchSchema, RsiPolicySchema } from "./rsi-model";

const iso = z.iso.datetime();

/**
 * A management scope names the unit the plugin manages: a Paseo **Project**.
 *
 * The scope is a deterministic, reversible wrapper around the host's opaque Project ID:
 *
 * ```
 * project:v1:<paseo project id>
 * ```
 *
 * Properties the rest of the plugin depends on:
 *
 - **Deterministic** — the same Project always produces the same scope, so a scope can be used as
   a storage key and compared for exact equality.
 - **Not confusable with a real Workspace ID** — the fixed prefix makes a scope impossible to
   mistake for the `wks/...` identifiers Paseo hands out for Workspaces. Every scope-taking RPC
 * validates the prefix, so a stale client that still sends a Workspace ID fails fast with a
   "select a project" error instead of silently binding to an unrelated scope.
 * - **Explicitly resolvable** — `parseProjectScope` returns the host Project ID again, so nothing
 *   has to guess which Project a stored record belongs to.
 * - **Free of display data** — the scope carries no title, directory, or branch. The client only
 *   ever transports the host's opaque identifier; every human-readable value comes from the host.
 *
 * The plugin's own runtime identity (`goal-agent` RPC names, `goal_…` record ids, `workspace-configs`
 * keys) is unchanged: this type only redefines *which host object* the plugin manages.
 */
export const PROJECT_SCOPE_PREFIX = "project:v1:";

/**
 * A management scope. Always starts with {@link PROJECT_SCOPE_PREFIX} and always carries a
 * non-empty Project id after it.
 *
 * The trailing refinement matters: `project:v1:` on its own would satisfy a bare prefix check
 * while {@link parseProjectScope} resolves it to `null`. A schema that accepted it would let a
 * client send a scope that no Project owns, so the two halves of the contract are kept in step
 * here instead of relying on a later check.
 */
export const ProjectScopeSchema = z
  .string()
  .min(1)
  .startsWith(PROJECT_SCOPE_PREFIX)
  .refine((value) => value.length > PROJECT_SCOPE_PREFIX.length, {
    message: "Project scope must carry a project id",
  });
export type ProjectScope = z.infer<typeof ProjectScopeSchema>;

/**
 * Builds the management scope for a host Project ID.
 *
 * The prefix is applied unconditionally, so the round trip through {@link parseProjectScope} returns
 * the original ID even when the host's ID itself starts with the prefix.
 */
export function projectScope(projectId: string): ProjectScope {
  const id = projectId.trim();
  if (!id) throw new Error("Project id is required");
  return `${PROJECT_SCOPE_PREFIX}${id}` as ProjectScope;
}

/**
 * Resolves a scope back to the host Project ID, or `null` when the value is not a scope.
 *
 * `null` is the answer for a real Paseo Workspace ID, an empty string, and any other non-scope
 * input; callers must treat it as "this is not a project scope" rather than coercing it.
 */
export function parseProjectScope(scope: string): string | null {
  if (typeof scope !== "string") return null;
  if (!scope.startsWith(PROJECT_SCOPE_PREFIX)) return null;
  const projectId = scope.slice(PROJECT_SCOPE_PREFIX.length);
  return projectId.length > 0 ? projectId : null;
}

/** Whether a value is a well-formed management scope. */
export function isProjectScope(value: string): boolean {
  return parseProjectScope(value) !== null;
}

/**
 * Normalizes a caller-supplied scope. Accepts either the scope itself or a bare Project ID and
 * always returns the canonical scope, so a client that sends the raw host ID and a client that
 * sends the scope the list RPC returned end up on the same scope.
 */
export function normalizeProjectScope(value: string): ProjectScope {
  const projectId = parseProjectScope(value) ?? value.trim();
  return projectScope(projectId);
}

/**
 * Plugin-level availability derived from Paseo. Non-active Projects stay readable but can never
 * start new work.
 */
export const ProjectStatusSchema = z.enum(["active", "archived", "missing", "inaccessible"]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

/**
 * A Project as the plugin sees it. Every field except the scope and the counters comes from the
 * host; the client never supplies a title, a directory, or a branch.
 */
export const ProjectSummarySchema = z.object({
  /** The management scope. The only identifier the client needs to select this Project. */
  scope: ProjectScopeSchema,
  /** The host's opaque Project ID. */
  projectId: z.string().min(1),
  /** Host-provided display name. */
  title: z.string(),
  /** Host-provided project root path. Empty when the host no longer exposes one. */
  directory: z.string(),
  /** Trusted base branch for new work. Never taken from an arbitrary session's current branch. */
  branch: z.string(),
  kind: z.enum(["directory", "git", "non_git"]),
  status: ProjectStatusSchema,
 configured: z.boolean(),
  paused: z.boolean(),
  available: z.boolean(),
  unavailableReason: z.string().nullable().default(null),
  /** Live (non-background, non-archived) Paseo Workspaces in this Project. */
  activeWorkspaces: z.number().int().nonnegative().default(0),
  /** Every Paseo Workspace observed for this Project, archived ones included. */
  workspaceCount: z.number().int().nonnegative().default(0),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/** Editable Project policy, shared by Host defaults, persisted config, and Project settings. */
export const provider = z.string().min(1);
export const verificationProfile = z.string();
export const automationMode = z.enum(["observe", "propose", "auto-low-risk"]);
export const nightlyTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const timezone = z.string();
export const vetoWindowMinutes = z.number().int().nonnegative().max(10080);
export const mergeMethod = z.enum(["squash", "merge", "rebase"]);
export const rsiCooldownMinutes = z.number().int().positive().max(1440);
export const automaticProvider = "automatic";

export const projectPolicyShape = {
  provider: provider.default(automaticProvider),
  verificationProfile: verificationProfile.default("default"),
  automationMode: automationMode.default("auto-low-risk"),
  nightlyTime: nightlyTime.default("03:00"),
  timezone: timezone.default("UTC"),
  vetoWindowMinutes: vetoWindowMinutes.default(60),
  mergeMethod: mergeMethod.default("squash"),
  rsiCooldownMinutes: rsiCooldownMinutes.default(60),
  rsiPolicy: RsiPolicySchema.default(RsiPolicySchema.parse({})),
};

export const projectPolicyPatchShape = {
  provider: provider.optional(),
  verificationProfile: verificationProfile.optional(),
  automationMode: automationMode.optional(),
  nightlyTime: nightlyTime.optional(),
  timezone: timezone.optional(),
  vetoWindowMinutes: vetoWindowMinutes.optional(),
  mergeMethod: mergeMethod.optional(),
  rsiCooldownMinutes: rsiCooldownMinutes.optional(),
  rsiPolicy: RsiPolicyPatchSchema.optional(),
};

/** Host-level defaults applied when a Project is bound for the first time. */
export const ProjectDefaultsSchema = z.object(projectPolicyShape);
export type ProjectDefaults = z.infer<typeof ProjectDefaultsSchema>;

/**
 * Persisted Project configuration.
 *
 * Identity and binding fields mirror the host and must never be supplied by the client: `scope`
 * is the management scope, `projectId` the host's opaque Project ID, `repoPath` the host-resolved
 * project root, and `baseBranch` the trusted base ref.
 */
export const ProjectConfigSchema = z.object({
  schemaVersion: z.literal(3),
  /** Management scope. Stored records keep the legacy `workspaceId` field name for this value. */
  scope: ProjectScopeSchema,
  /** Host Project ID. */
  projectId: z.string().min(1),
  /** Project root path resolved from the host. */
  repoPath: z.string().min(1),
  /** Project kind as reported by the host registry. */
  kind: z.enum(["directory", "git", "non_git"]).default("directory"),
  /** Trusted base branch. */
  baseBranch: z.string().min(1),
  executionBaselineLocked: z.boolean().optional(),
  bindingVersion: z.number().int().positive().default(1),
  boundAt: iso,
  lastSeenAt: iso,
  ...projectPolicyShape,
  paused: z.boolean().default(false),
  /**
   * Set when the Project-scope migration found conflicting pre-Project configurations for this
   * Project. A conflicted scope keeps its history readable but is paused for new work until an
   * operator resolves it; the reason is shown verbatim in the UI.
   */
  conflictReason: z.string().nullable().default(null),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/** Editable Project policy; intentionally omits all identity and binding fields. */
export const ProjectSettingsSchema = ProjectDefaultsSchema.extend({
  paused: z.boolean().default(false),
});
export type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

/**
 * Client patch for Project settings. Every field is optional and no defaults are materialized
 * here: the server merges the patch over the stored config, then validates the complete settings
 * object. RSI policy is partial at the nested level too, so changing one toggle cannot reset the
 * operator's other policy fields.
 */
export const ProjectSettingsPatchSchema = z.object({
  ...projectPolicyPatchShape,
  paused: z.boolean().optional(),
}).strict();
export type ProjectSettingsPatch = z.infer<typeof ProjectSettingsPatchSchema>;
