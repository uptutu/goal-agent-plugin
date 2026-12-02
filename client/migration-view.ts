import type { LegacyRecordSummary, MigrationStatus } from "../shared/migration-rpc";
import type { Translate } from "./messages";

/** The Workspace fields the mapping picker reads; a subset of `WorkspaceSummary`. */
export type MappingWorkspace = {
  workspaceId: string;
  title: string;
  /** Bound through `workspace.select` at least once, which is what the server requires. */
  configured: boolean;
};

export type MappingTarget = MappingWorkspace & {
  selectable: boolean;
  /** Why this Workspace cannot be mapped to, or null when it can. */
  reason: string | null;
};

export type LegacyMappingBannerView = {
  revision: string;
  unmapped: string[];
  mapped: Record<string, string>;
  unowned: LegacyRecordSummary[];
  title: string;
  detail: string;
  pickerDetail: string;
  unownedTitle: string;
  unownedDetail: string;
};

/**
 * Whether the Legacy mapping banner renders, and its copy.
 *
 * The copy deliberately does not mention candidate matches: `migrationStatusRpc` exposes only
 * `{ revision, mapped, unmapped, changedGoals }`, so the journal's `candidates` are not available
 * to the client and the picker lists every Workspace rather than a shortlist. Claiming otherwise
 * would promise an affordance the UI cannot deliver.
 *
 * A missing status (still loading) renders nothing. An empty revision hides mapping actions, but
 * ownerless proposals/approvals still render as read-only summaries because they have no mapping
 * path and would otherwise remain invisible.
 */
export function legacyMappingBanner(status: MigrationStatus | undefined, t: Translate): LegacyMappingBannerView | null {
  if (!status) return null;
  const unowned = status.unowned ?? [];
  const canMap = Boolean(status.revision) && status.unmapped.length > 0;
  if (!canMap && !unowned.length) return null;
  return {
    revision: status.revision,
    unmapped: canMap ? status.unmapped : [],
    mapped: status.mapped,
    unowned,
    title: canMap ? t("migration.pending", { count: status.unmapped.length }) : t("migration.unownedTitle"),
    detail: canMap ? t("migration.detail") : t("migration.unownedDetail"),
    pickerDetail: t("migration.pickerDetail"),
    unownedTitle: t("migration.unownedTitle"),
    unownedDetail: t("migration.unownedDetail"),
  };
}

/**
 * Annotates every Workspace with whether it can receive this mapping. Nothing is filtered out: the
 * operator should see the full set and why a particular Workspace is unavailable, rather than
 * wondering where it went.
 *
 * Two server-enforced rules are surfaced here. An unbound Workspace is rejected as `NOT_FOUND`
 * (binding is the proof it resolved through Paseo and is not a background Workspace), and a
 * Workspace another legacy project already owns is rejected as `INVALID_INPUT` — one owner per
 * Workspace. The binding reason is reported first because it is the one the operator can fix.
 */
export function mappingTargets(workspaces: MappingWorkspace[], mapped: Record<string, string>, t: Translate): MappingTarget[] {
  const ownerByWorkspace = new Map(Object.entries(mapped).map(([legacyProjectId, workspaceId]) => [workspaceId, legacyProjectId]));
  return workspaces.map((workspace) => {
    if (!workspace.configured) {
      return { ...workspace, selectable: false, reason: t("migration.bindFirst") };
    }
    const owner = ownerByWorkspace.get(workspace.workspaceId);
    if (owner) {
      return { ...workspace, selectable: false, reason: t("migration.alreadyOwns", { owner }) };
    }
    return { ...workspace, selectable: true, reason: null };
  });
}
