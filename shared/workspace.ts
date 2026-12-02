import { z } from "zod";
import { RsiPolicySchema } from "./rsi-model";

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
const workspacePolicyShape = {
  provider: z.string().min(1).default("codex/gpt-5.4"),
  verificationProfile: z.string().default("default"),
  automationMode: z.enum(["observe", "propose", "auto-low-risk"]).default("auto-low-risk"),
  nightlyTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("03:00"),
  timezone: z.string().default("UTC"),
  vetoWindowMinutes: z.number().int().nonnegative().max(10080).default(60),
  mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
  rsiCooldownMinutes: z.number().int().positive().max(1440).default(60),
  rsiPolicy: RsiPolicySchema.default(RsiPolicySchema.parse({})),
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
