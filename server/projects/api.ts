import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { ProjectConfig, ProjectSummary } from "../../shared/project";
import { ProjectSummarySchema } from "../../shared/project";
import { projectListRpc, projectSelectRpc } from "../../shared/project-rpc";
import { projectSettingsReadRpc, projectSettingsSaveRpc } from "../../shared/settings-rpc";
import type { ProjectRegistry, ProjectSelection } from "./registry";

/** The slice of the resolver the list RPC depends on; kept narrow for testability. */
export interface ProjectListResolver {
  list(): Promise<ProjectSummary[]>;
}

export type ProjectApiServices = {
  registry: ProjectRegistry;
  resolver: ProjectListResolver;
};

/** Reason surfaced when the Paseo project list fails and summaries are synthesized from persisted configs. */
export const PROJECT_LIST_OUTAGE_REASON = "Paseo project list unavailable; projects shown read-only from persisted state";

/** Reason surfaced when resolving one Project for a snapshot read fails. */
export const PROJECT_RESOLVE_OUTAGE_REASON = "Paseo unreachable; project shown read-only from persisted state";

/** Reason surfaced when a persisted Project is no longer returned by the host. */
export const PROJECT_MISSING_REASON = "Project not found in Paseo";

/**
 * Synthesizes a read-only summary from a persisted Project config when the host cannot be
 * reached. `status: "inaccessible"` and `available: false` keep new work from starting while the
 * persisted binding (`directory` and `branch` from the config) and its history stay readable.
 */
export function degradedProjectSummary(config: ProjectConfig, unavailableReason: string): ProjectSummary {
  return ProjectSummarySchema.parse({
    scope: config.scope,
    projectId: config.projectId,
    title: config.projectId,
    directory: config.repoPath,
    branch: config.baseBranch,
    kind: config.kind,
    status: "inaccessible",
    configured: true,
    paused: config.paused || config.conflictReason !== null,
    available: false,
    unavailableReason: config.conflictReason ?? unavailableReason,
    activeWorkspaces: 0,
    workspaceCount: 0,
  });
}

/**
 * Merges persisted registry state into the host's Project summaries by exact scope, so the UI sees
 * accurate `configured` and `paused` state. Resolver summaries report `configured: false` on their
 * own; a matching config marks the Project configured and carries its pause and conflict state.
 * Projects the host no longer returns are appended as missing/read-only rows from their persisted
 * configs, so a removed Project remains selectable for history reads.
 *
 * Outage degradation: when `resolver.list()` fails, the persisted configs become read-only
 * summaries instead of an error, so history is never discarded while the host is down.
 */
export async function listProjects(registry: ProjectRegistry, resolver: ProjectListResolver): Promise<{ projects: ProjectSummary[] }> {
  const configs = await registry.list();
  let summaries: ProjectSummary[];
  try {
    summaries = await resolver.list();
  } catch {
    summaries = configs.map((config) => degradedProjectSummary(config, PROJECT_LIST_OUTAGE_REASON));
  }
  const configured = new Map(configs.map((config) => [config.scope, config]));
  const listed = new Set(summaries.map((summary) => summary.scope));
  const merged = summaries.map((summary) => {
    const config = configured.get(summary.scope);
    if (!config) return summary;
    return {
      ...summary,
      configured: true,
      paused: config.paused || config.conflictReason !== null,
      available: summary.available && config.conflictReason === null,
      unavailableReason: config.conflictReason ?? summary.unavailableReason,
    };
  });
  for (const config of [...configs].sort((a, b) => a.scope.localeCompare(b.scope))) {
    if (listed.has(config.scope)) continue;
    merged.push({
      ...degradedProjectSummary(config, PROJECT_MISSING_REASON),
      status: "missing",
      unavailableReason: config.conflictReason ?? PROJECT_MISSING_REASON,
    });
  }
  return { projects: merged };
}

export async function selectProject(registry: ProjectRegistry, input: { workspaceId: string }): Promise<ProjectSelection> {
  return registry.select(input.workspaceId);
}

export function registerProjectApi(
  server: PluginServerContext,
  services: (context: PluginHandlerContext) => Promise<ProjectApiServices>,
  listServices: (context: PluginHandlerContext) => Promise<ProjectApiServices>,
) {
  server.handle(projectListRpc, async (_input, context) => {
    const resolved = await listServices(context);
    return listProjects(resolved.registry, resolved.resolver);
  });
  server.handle(projectSelectRpc, async (input, context) => {
    const resolved = await services(context);
    return selectProject(resolved.registry, input);
  });
  server.handle(projectSettingsReadRpc, async (input, context) => (await services(context)).registry.readSettings(input.workspaceId));
  server.handle(projectSettingsSaveRpc, async (input, context) => (await services(context)).registry.saveSettings(input));
}
