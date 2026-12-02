import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkspaceDefaultsSchema, WorkspaceIdSchema, WorkspaceSettingsPatchSchema, WorkspaceSettingsSchema } from "./workspace";

/**
 * Host runtime settings: the state directory, global memory, maintenance cadence, and the
 * canonical `workspaceDefaults` applied when a Workspace is bound for the first time. These RPCs
 * intentionally stay Host-level — they are not a Workspace settings surface, and they never edit
 * per-Workspace policy or pause state.
 *
 * The save input is strict so the deprecated top-level single-project policy fields (`projectId`,
 * `repoPath`, `provider`, `automationMode`, `paused`, `rsiPolicy`, …) can never be written from
 * the Host form: Workspace policy lives in `workspaceDefaults` (defaults) and the Workspace
 * settings RPCs below (per-Workspace overrides), and pause is Workspace-scoped only.
 */
export const settingsReadRpc = defineRpc({ name: "goal-agent.settings.read", input: z.object({}), output: z.object({ revision: z.string(), values: z.record(z.string(), z.unknown()) }) });
export const settingsSaveRpc = defineRpc({
  name: "goal-agent.settings.save",
  input: z.object({ revision: z.string(), values: z.object({
    stateDir: z.string(), defaultBranch: z.string().min(1),
    /** Canonical Host-level policy for newly bound Workspaces; replaces the deprecated top-level fields. */
    workspaceDefaults: WorkspaceDefaultsSchema,
    globalMemoryDir: z.string().optional(), globalMemoryMode: z.enum(["off", "read-only", "propose"]).optional(),
    deepReviewIntervalDays: z.number().int().positive().optional(), weeklyMaintenanceDay: z.number().int().min(0).max(6).optional(), monthlyMaintenanceDay: z.number().int().min(1).max(28).optional(), dailySecurityScan: z.boolean().optional(), trustedVerificationCommands: z.array(z.array(z.string())).optional(),
  }).strict() }),
  output: z.object({ revision: z.string(), values: z.record(z.string(), z.unknown()) }),
});

/**
 * Workspace settings: the editable per-Workspace policy with optimistic revisions. Identity and
 * binding fields (`repoPath`, `paseoProjectId`, `baseBranch`, …) come from Paseo and are never
 * client-writable, so the values schema is strict — a client that smuggles binding fields is
 * rejected at the contract boundary.
 */
export const workspaceSettingsReadRpc = defineRpc({
  name: "goal-agent.workspace-settings.read",
  input: z.object({ workspaceId: WorkspaceIdSchema }),
  output: z.object({ revision: z.string(), values: WorkspaceSettingsSchema }),
});
export const workspaceSettingsSaveRpc = defineRpc({
  name: "goal-agent.workspace-settings.save",
  input: z.object({ workspaceId: WorkspaceIdSchema, revision: z.string().min(1), values: WorkspaceSettingsPatchSchema }),
  output: z.object({ revision: z.string(), values: WorkspaceSettingsSchema }),
});
