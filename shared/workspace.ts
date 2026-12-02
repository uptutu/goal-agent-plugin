import { z } from "zod";
import { RsiPolicyPatchSchema, RsiPolicySchema } from "./rsi-model";
import { projectPolicyPatchShape, projectPolicyShape } from "./project";

const iso = z.iso.datetime();

/**
 * A management scope is an opaque, stable string. Compare exact values only and never use it as a
 * filesystem path; persisted records use `workspaceStateKey` instead.
 *
 * Since 2026-12-02 the management scope is a **Project scope** (`project:v1:<project id>`) — see
 * `shared/project.ts`. The field name `workspaceId` is retained on stored records and RPC inputs
 * for storage and wire compatibility; the *value* is a Project scope, never a Paseo Workspace ID.
 */
export const WorkspaceIdSchema = z.string().min(1);
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;

/**
 * Plugin-level availability derived from Paseo. Non-active scopes stay readable but can never
 * start new work.
 */
export const WorkspaceStatusSchema = z.enum(["active", "archived", "missing", "inaccessible"]);
export type WorkspaceStatus = z.infer<typeof WorkspaceStatusSchema>;

/**
 * @deprecated Superseded by `ProjectSummary` in `shared/project.ts`. Kept parseable so
 * Workspace-era records stay readable during the Project-scope migration.
 */
export const WorkspaceSummarySchema = z.object({
  workspaceId: WorkspaceIdSchema,
  title: z.string(),
  paseoProjectId: z.string(),
  projectDisplayName: z.string(),
  directory: z.string(),
  branch: z.string(),
  status: WorkspaceStatusSchema,
  configured: z.boolean(),
  paused: z.boolean(),
  available: z.boolean(),
  unavailableReason: z.string().nullable().default(null),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

/** Host-level defaults applied when a Workspace is bound for the first time. */
export const WorkspaceDefaultsSchema = z.object(projectPolicyShape);
export type WorkspaceDefaults = z.infer<typeof WorkspaceDefaultsSchema>;

/**
 * Persisted Workspace-era configuration (schema version 2).
 *
 * @deprecated Superseded by `ProjectConfig` in `shared/project.ts`. **Read-only**: the
 * Project-scope migration reads these records to recover each Workspace's host Project ID, and
 * nothing writes them any more.
 */
export const WorkspaceConfigSchema = z.object({
  schemaVersion: z.literal(2),
  workspaceId: WorkspaceIdSchema,
  paseoProjectId: z.string().min(1),
  repoPath: z.string().min(1),
  baseBranch: z.string().min(1),
  bindingVersion: z.number().int().positive().default(1),
  boundAt: iso,
  lastSeenAt: iso,
  ...projectPolicyShape,
  paused: z.boolean().default(false),
});
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

/** Editable Workspace policy; intentionally omits all identity and binding fields. */
export const WorkspaceSettingsSchema = z.object(projectPolicyShape).extend({
  paused: z.boolean().default(false),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

/**
 * Client patch for Workspace settings. Every field is optional and no defaults are materialized
 * here: the server merges the patch over the stored config, then validates the complete settings
 * object. RSI policy is partial at the nested level too, so changing one toggle cannot reset the
 * operator's other policy fields.
 */
export const WorkspaceSettingsPatchSchema = z.object({
  ...projectPolicyPatchShape,
  paused: z.boolean().optional(),
}).strict();
export type WorkspaceSettingsPatch = z.infer<typeof WorkspaceSettingsPatchSchema>;
