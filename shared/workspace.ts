import { z } from "zod";
import { RsiPolicyPatchSchema, RsiPolicySchema } from "./rsi-model";

const iso = z.iso.datetime();

/**
 * A Paseo Workspace ID is an opaque, stable string. Compare exact values only and never use it
 * as a filesystem path; persisted records use `workspaceStateKey` instead.
 */
export const WorkspaceIdSchema = z.string().min(1);
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;

/**
 * Plugin-level availability derived from Paseo. Non-active Workspaces stay readable but can never
 * start new work.
 */
export const WorkspaceStatusSchema = z.enum(["active", "archived", "missing", "inaccessible"]);
export type WorkspaceStatus = z.infer<typeof WorkspaceStatusSchema>;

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

/** Editable Workspace policy, shared by defaults, persisted config, and Workspace settings. */
const provider = z.string().min(1);
const verificationProfile = z.string();
const automationMode = z.enum(["observe", "propose", "auto-low-risk"]);
const nightlyTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const timezone = z.string();
const vetoWindowMinutes = z.number().int().nonnegative().max(10080);
const mergeMethod = z.enum(["squash", "merge", "rebase"]);
const rsiCooldownMinutes = z.number().int().positive().max(1440);
const workspacePolicyShape = {
  provider: provider.default("codex/gpt-5.4"),
  verificationProfile: verificationProfile.default("default"),
  automationMode: automationMode.default("auto-low-risk"),
  nightlyTime: nightlyTime.default("03:00"),
  timezone: timezone.default("UTC"),
  vetoWindowMinutes: vetoWindowMinutes.default(60),
  mergeMethod: mergeMethod.default("squash"),
  rsiCooldownMinutes: rsiCooldownMinutes.default(60),
  rsiPolicy: RsiPolicySchema.default(RsiPolicySchema.parse({})),
};
const workspacePolicyPatchShape = {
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

/** Host-level defaults applied when a Workspace is bound for the first time. */
export const WorkspaceDefaultsSchema = z.object(workspacePolicyShape);
export type WorkspaceDefaults = z.infer<typeof WorkspaceDefaultsSchema>;

/**
 * Persisted Workspace configuration. Identity and binding fields mirror Paseo and must never be
 * supplied by the client; `repoPath` is the Paseo-resolved Workspace directory.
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
  ...workspacePolicyShape,
  paused: z.boolean().default(false),
});
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

/** Editable Workspace policy; intentionally omits all identity and binding fields. */
export const WorkspaceSettingsSchema = WorkspaceDefaultsSchema.extend({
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
  ...workspacePolicyPatchShape,
  paused: z.boolean().optional(),
}).strict();
export type WorkspaceSettingsPatch = z.infer<typeof WorkspaceSettingsPatchSchema>;
