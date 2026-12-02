import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { WorkspaceConfig, WorkspaceSummary } from "../../shared/workspace";
import { WorkspaceSummarySchema } from "../../shared/workspace";
import { workspaceListRpc, workspaceSelectRpc } from "../../shared/workspace-rpc";
import { workspaceSettingsReadRpc, workspaceSettingsSaveRpc } from "../../shared/settings-rpc";
import type { WorkspaceRegistry, WorkspaceSelection } from "./registry";
import { registerOnce } from "../register-once";

/** The slice of the resolver the list RPC depends on; kept narrow for testability. */
export interface WorkspaceListResolver {
  list(): Promise<WorkspaceSummary[]>;
}

export type WorkspaceApiServices = {
  registry: WorkspaceRegistry;
  resolver: WorkspaceListResolver;
};

/** Reason surfaced when the Paseo list call fails and summaries are synthesized from persisted configs. */
export const WORKSPACE_LIST_OUTAGE_REASON = "Paseo Workspace list unavailable; Workspaces shown read-only from persisted state";

/** Reason surfaced when resolving one Workspace for a snapshot read fails. */
export const WORKSPACE_RESOLVE_OUTAGE_REASON = "Paseo unreachable; Workspace shown read-only from persisted state";

/** Reason surfaced when a persisted Workspace is no longer returned by Paseo. */
export const WORKSPACE_MISSING_REASON = "Workspace not found in Paseo";

/**
 * Synthesizes a read-only summary from a persisted Workspace config when Paseo cannot be
 * reached. `status: "inaccessible"` / `available: false` keep new work from starting while the
 * persisted binding (`directory`/`branch` from config) and its history stay readable. The
 * config carries no display name, so the opaque Workspace id stands in for `title`.
 */
export function degradedWorkspaceSummary(config: WorkspaceConfig, unavailableReason: string): WorkspaceSummary {
  return WorkspaceSummarySchema.parse({
    workspaceId: config.workspaceId,
    title: config.workspaceId,
    paseoProjectId: config.paseoProjectId,
    projectDisplayName: "",
    directory: config.repoPath,
    branch: config.baseBranch,
    status: "inaccessible",
    configured: true,
    paused: config.paused,
    available: false,
    unavailableReason,
  });
}

/**
 * Merges persisted registry config into Paseo resolver summaries by exact `workspaceId` so the UI
 * sees accurate `configured` and `paused` state. Resolver summaries report `configured: false` /
 * `paused: false` on their own; a matching config marks the Workspace configured and carries its
 * pause override. Workspaces the resolver does not return are appended as missing/read-only rows
 * from their persisted configs, so removed Workspaces remain selectable for history reads.
 *
 * Outage degradation: when `resolver.list()` fails, the persisted configs become read-only
 * summaries instead of an error, so history is never discarded while Paseo is down.
 */
export async function listWorkspaces(registry: WorkspaceRegistry, resolver: WorkspaceListResolver): Promise<{ workspaces: WorkspaceSummary[] }> {
  const configs = await registry.list();
  let summaries: WorkspaceSummary[];
  try {
    summaries = await resolver.list();
  } catch {
    summaries = configs.map((config) => degradedWorkspaceSummary(config, WORKSPACE_LIST_OUTAGE_REASON));
  }
  const configured = new Map(configs.map((config) => [config.workspaceId, config]));
  const listed = new Set(summaries.map((summary) => summary.workspaceId));
  const merged = summaries.map((summary) => {
    const config = configured.get(summary.workspaceId);
    return config ? { ...summary, configured: true, paused: config.paused } : summary;
  });
  // A removed Workspace is absent from Paseo's list, not deleted from plugin history. Keep its
  // persisted binding in the picker as a missing/read-only row so it remains selectable after a
  // reload; `registry.select` preserves the config while returning `available: false`.
  for (const config of [...configs].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))) {
    if (listed.has(config.workspaceId)) continue;
    merged.push({
      ...degradedWorkspaceSummary(config, WORKSPACE_MISSING_REASON),
      status: "missing",
      unavailableReason: WORKSPACE_MISSING_REASON,
    });
  }
  return { workspaces: merged };
}

export async function selectWorkspace(registry: WorkspaceRegistry, input: { workspaceId: string }): Promise<WorkspaceSelection> {
  return registry.select(input.workspaceId);
}

/**
 * Registers every Workspace handler once. `services` is resolved lazily and asynchronously per
 * call, so a settings/reload re-boot can swap in a fresh registry/resolver without re-registering
 * handlers (register-once ruling), and a call during the first-boot window waits for boot instead
 * of failing.
 */
export function registerWorkspaceApi(server: PluginServerContext, services: () => Promise<WorkspaceApiServices>, registered?: Set<string>) {
  registerOnce(registered, workspaceListRpc.name, () => server.handle(workspaceListRpc, async () => {
    const resolved = await services();
    return listWorkspaces(resolved.registry, resolved.resolver);
  }));
  registerOnce(registered, workspaceSelectRpc.name, () => server.handle(workspaceSelectRpc, async (input) => {
    const resolved = await services();
    return selectWorkspace(resolved.registry, input);
  }));
  registerOnce(registered, workspaceSettingsReadRpc.name, () => server.handle(workspaceSettingsReadRpc, async (input) => (await services()).registry.readSettings(input.workspaceId)));
  registerOnce(registered, workspaceSettingsSaveRpc.name, () => server.handle(workspaceSettingsSaveRpc, async (input) => (await services()).registry.saveSettings(input)));
}
