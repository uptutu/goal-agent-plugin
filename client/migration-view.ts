import type { LegacyRecordSummary, MigrationStatus } from "../shared/migration-rpc";
import type { Translate } from "./messages";

/** The Project fields the mapping picker reads; a subset of `ProjectSummary`. */
export type MappingProject = {
  scope: string;
  title: string;
  /** Bound through `project.select` at least once, which is what the server requires. */
  configured: boolean;
};

export type MappingTarget = MappingProject & {
  selectable: boolean;
  /** Why this Project cannot be mapped to, or null when it can. */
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

/** Compatibility fallback for statuses that predate `owners`: invert legacy→scope mapping. */
function ownersFromMapped(mapped: Record<string, string>): Record<string, string> {
  const owners = new Map<string, string>();
  const entries = Object.entries(mapped).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  for (const [legacyProjectId, scope] of entries) {
    // Old journals can contain duplicate scope values. Pick the lexicographically first
    // legacy owner so the fallback is deterministic and never depends on object insertion order.
    if (!owners.has(scope)) owners.set(scope, legacyProjectId);
  }
  return Object.fromEntries(owners);
}

/**
 * Whether the Legacy mapping banner renders, and its copy.
 *
 * The copy deliberately does not mention candidate matches: the migration status RPC exposes
 * mapping state, the manual∪mapped `owners` union, and ownerless summaries, but not the
 * journal's candidates. The picker therefore lists every Project rather than a shortlist.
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
 * Annotates every Project with whether it can receive this mapping. Nothing is filtered out: the
 * operator should see the full set and why a particular Project is unavailable, rather than
 * wondering where it went.
 *
 * Two server-enforced rules are surfaced here. An unbound Project is rejected as `NOT_FOUND`
 * (binding is the proof it resolved through Paseo and is not a background Workspace), and a
 * Project another legacy project already owns is rejected as `INVALID_INPUT` — one owner per
 * Project. The binding reason is reported first because it is the one the operator can fix.
 */
export function mappingTargets(projects: MappingProject[], owners: Record<string, string>, t: Translate): MappingTarget[] {
  const ownerByScope = new Map(Object.entries(owners));
  return projects.map((project) => {
    if (!project.configured) {
      return { ...project, selectable: false, reason: t("migration.bindFirst") };
    }
    const owner = ownerByScope.get(project.scope);
    if (owner) {
      return { ...project, selectable: false, reason: t("migration.alreadyOwns", { owner }) };
    }
    return { ...project, selectable: true, reason: null };
  });
}
