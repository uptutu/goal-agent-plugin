import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { AgentLanguagePreferenceSchema } from "./agent-language";
import { WorkspaceDefaultsSchema } from "./workspace";

/** Fields a previous single-project Host setting maps into a Workspace's initial policy. */
const legacyWorkspaceDefaultKeys = [
  "provider",
  "verificationProfile",
  "automationMode",
  "nightlyTime",
  "timezone",
  "vetoWindowMinutes",
  "mergeMethod",
  "rsiCooldownMinutes",
  "rsiPolicy",
] as const;

/**
 * Version 3 stored the single-project policy at the top level. Version 4 treats those values as
 * Host-level defaults for newly bound Workspaces.
 *
 * The legacy top-level keys are left in place rather than deleted. Removing them would discard the
 * only record of what an upgrading install was configured with, and the Workspace migration has not
 * necessarily mapped every record yet — a user who needs to recover a pre-migration setting must
 * still be able to read it. Nothing writes or reads them at runtime any more (Phase 4).
 */
export function migrateStateSettings(values: unknown): Record<string, unknown> {
  const source: Record<string, unknown> = values && typeof values === "object" && !Array.isArray(values)
    ? { ...(values as Record<string, unknown>) }
    : {};
  if (source.workspaceDefaults && typeof source.workspaceDefaults === "object") return source;
  const defaults: Record<string, unknown> = {};
  for (const key of legacyWorkspaceDefaultKeys) defaults[key] = source[key];
  return { ...source, workspaceDefaults: WorkspaceDefaultsSchema.parse(defaults) };
}

export const stateSettings = defineSettings({
  id: "state",
  scope: "host",
  version: 4,
  migrate: (values) => migrateStateSettings(values),
  schema: z.object({
    stateDir: z.string().default(""),
    /**
     * @deprecated Not a runtime identity input (Phase 4). Project identity is the Paseo Workspace;
     * this is retained only so an upgrading install's value stays readable until the migration has
     * mapped every record.
     */
    projectId: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
    /**
     * @deprecated Not a runtime input (Phase 4). Workspace directories are resolved from Paseo and
     * are never client-supplied; retained for the same read-only reason as `projectId`.
     */
    repoPath: z.string().optional(),
    defaultBranch: z.string().default("main"),
    /**
     * @deprecated The pre-v4 top-level single-project policy. Superseded by `workspaceDefaults`
     * (Host defaults) and per-Workspace settings; read by nothing at runtime, kept readable so an
     * upgrading install does not silently lose its previous configuration.
     */
    ...WorkspaceDefaultsSchema.shape,
    /** Host-level policy applied when a Workspace is bound for the first time. */
    workspaceDefaults: WorkspaceDefaultsSchema.default(WorkspaceDefaultsSchema.parse({})),
    globalMemoryDir: z.string().default(""),
    agentLanguage: AgentLanguagePreferenceSchema.default("auto"),
    globalMemoryMode: z.enum(["off", "read-only", "propose"]).default("read-only"),
    deepReviewIntervalDays: z.number().int().positive().max(30).default(7),
    weeklyMaintenanceDay: z.number().int().min(0).max(6).default(0),
    monthlyMaintenanceDay: z.number().int().min(1).max(28).default(1),
    dailySecurityScan: z.boolean().default(true),
    trustedVerificationCommands: z.array(z.array(z.string())).default([]),
    /**
     * @deprecated Legacy single-project pause. Pause is Workspace-scoped (`WorkspaceConfig.paused`)
     * and is never written by the Host form or read at runtime.
     */
    paused: z.boolean().default(false),
  }),
});
