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
  owners: Record<string, string>;
  unowned: LegacyRecordSummary[];
  title: string;
  detail: string;
  pickerDetail: string;
  unownedTitle: string;
  unownedDetail: string;
};

/** Compatibility fallback for statuses that predate `owners`: invert project→Workspace mapping. */
function ownersFromMapped(mapped: Record<string, string>): Record<string, string> {
  const owners = new Map<string, string>();
  const entries = Object.entries(mapped).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  for (const [legacyProjectId, workspaceId] of entries) {
    // Old journals can contain duplicate Workspace values. Pick the lexicographically first
    // legacy owner so the fallback is deterministic and never depends on object insertion order.
    if (!owners.has(workspaceId)) owners.set(workspaceId, legacyProjectId);
  }
  return Object.fromEntries(owners);
}

/**
 * Whether the Legacy mapping banner renders, and its copy.
 *
 * The copy deliberately does not mention candidate matches: `migrationStatusRpc` exposes mapping
 * state, the manual∪mapped `owners` union, and ownerless summaries, but not the journal's
 * `candidates`. The picker therefore lists every Workspace rather than a shortlist.
 *
 * A missing status (still loading) renders nothing. An empty revision hides mapping actions, but
 * ownerless Legacy records still render as read-only summaries because they have no automatic
 * mapping path and would otherwise remain invisible.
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
    owners: status.owners ?? ownersFromMapped(status.mapped),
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
export function mappingTargets(workspaces: MappingWorkspace[], owners: Record<string, string>, t: Translate): MappingTarget[] {
  const ownerByWorkspace = new Map(Object.entries(owners));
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
