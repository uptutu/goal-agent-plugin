import { createHash } from "node:crypto";
import { cp, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { PaseoApi, PaseoWorkspace } from "@getpaseo/client";

import type { GoalRecord } from "../../shared/model";
import type { WorkspaceConfig } from "../../shared/workspace";
import { DomainError } from "../errors";
import { stableStringify } from "../host-settings";
import { workspaceStateKey } from "../workspaces/key";
import { StateStore } from "./store";

/**
 * Workspace migration (Phase 4).
 *
 * Maps legacy project identities onto Paseo Workspace IDs and backfills every domain collection.
 * Four invariants hold for both entry points:
 *
 * 1. **Backed up.** The state directory is copied to a sibling directory *before* the first
 *    record write, so any mapping is reversible. A run that changes nothing takes no backup.
 * 2. **Journaled.** `meta/workspace-migration` records the mapping, the ambiguous candidates, the
 *    re-keys, and a revision. Manual mappings are sticky, so a later automatic rerun never
 *    overrides an operator decision.
 * 3. **Idempotent.** Only records whose value would actually change are written; a rerun over a
 *    migrated directory reports zero changes.
 * 4. **Never guesses.** A legacy project matches a Workspace only when exactly one Workspace's
 *    resolved directory equals its `repoPath`. Zero or multiple matches stay unmapped and the
 *    records stay legacy — ownership is an operator decision, not a heuristic.
 *
 * **One owner per Workspace (ruling).** A Workspace may own at most one legacy project. Two legacy
 * projects resolving to the same Workspace are *both* left unmapped rather than merged, and
 * `mapLegacyProject` refuses a Workspace another legacy project already owns. Merging two legacy
 * histories into one Workspace would collide on every Workspace-derived filename key, and the
 * second project's re-keyed collections would be stranded as conflicts.
 *
 * Workspace IDs are opaque strings: they appear verbatim inside record fields for exact matching,
 * and every Workspace-derived StateStore *filename* key goes through `workspaceStateKey`.
 */

const JOURNAL_COLLECTION = "meta";
const JOURNAL_ID = "workspace-migration";
const DEFAULT_LIST_PAGE_SIZE = 50;

/** A re-keyed record: the filename key moved from a raw legacy project ID to a hashed Workspace key. */
export type MigrationRekey = { collection: string; from: string; to: string };

export type WorkspaceMigrationReport = {
  schemaVersion: 1;
  /** Revision of the mapping state; manual mapping must present the current one. */
  revision: string;
  startedAt: string;
  finishedAt: string;
  /** Legacy project ID → Workspace ID for every resolved owner. */
  mapped: Record<string, string>;
  /**
   * Legacy project IDs that stay legacy: no match, an ambiguous match, a Workspace another legacy
   * project would also claim, or no known `repoPath`.
   */
  unmapped: string[];
  /** Every Workspace an unmapped project could have matched; journal-only, never auto-applied. */
  candidates: Record<string, string[]>;
  /** Operator-chosen mappings; sticky across later automatic reruns. */
  manual: Record<string, string>;
  /** Automatic mappings once applied; sticky so directory changes cannot reassign history. */
  automatic?: Record<string, string>;
  changedGoals: number;
  /** Records written per collection in this run. */
  changed: Record<string, number>;
  rekeyed: MigrationRekey[];
  /**
   * Re-keys not applied because the target filename already held a record. The source record is
   * preserved on its legacy key with its `workspaceId` backfilled, so it stays discoverable in the
   * scoped snapshot rather than being lost or overwritten.
   */
  conflicts?: MigrationRekey[];
  /** Last sibling backup taken before a writing run; retained across later no-op runs. */
  backupDir: string | null;
};

/** The slice of `WorkspaceRegistry` manual mapping depends on; kept narrow for testability. */
export interface WorkspaceRegistryLike {
  get(workspaceId: string): Promise<WorkspaceConfig | null>;
}

/** Collections whose records carry a legacy `projectId` and gain a `workspaceId` owner. */
const OWNER_COLLECTIONS = ["rsi-reports", "opportunities", "skill-proposals", "policy-suggestions", "lessons"] as const;

/** Collections joined to their owner through `goalId`, with the owner field each one uses. */
const GOAL_OWNED_COLLECTIONS: Array<{ collection: string; field: "workspaceId" | "ownerWorkspaceId" }> = [
  { collection: "runs", field: "ownerWorkspaceId" },
  { collection: "effects", field: "workspaceId" },
  { collection: "locks", field: "workspaceId" },
];

type PlanWrite = { kind: "write"; collection: string; id: string; value: unknown };
type PlanRekey = { kind: "rekey"; collection: string; from: string; to: string; value: unknown };
type PlanConflict = { kind: "conflict"; collection: string; from: string; to: string };
type PlanItem = PlanWrite | PlanRekey | PlanConflict;

type LegacyProject = { id: string; repoPath: string | null };

/** Record shape every owner-bearing collection shares during the transition. */
type OwnedRecord = { projectId?: string; workspaceId?: string };

/**
 * Migration-only owner resolution. An explicit `workspaceId` wins; otherwise the legacy
 * `projectId` is resolved through the operator/automatic mapping. Runtime code must never use
 * this fallback, because an unmapped legacy ID can equal an unrelated Workspace ID.
 */
export function migrationOwnerId(record: OwnedRecord, mapping: Record<string, string>): string | undefined {
  return record.workspaceId ?? (record.projectId ? mapping[record.projectId] : undefined);
}

/**
 * Whether a string can be a StateStore filename key at all. Legacy `projectId` is a free-form
 * string, so an owner like `proj/unsafe:id` could never have been written as a filename — probing
 * for it would throw INVALID_STATE_KEY and abort the whole migration instead of simply finding
 * nothing. Mirrors `StateStore.path`'s own check.
 */
function isStateKey(value: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(value);
}

/**
 * Whether a key segment is a `workspaceStateKey` digest rather than a legacy project identity.
 * Composite keys written by the Workspace-era code embed the digest, so a key-derived owner
 * candidate matching this shape must be rejected: registering it would create a phantom legacy
 * project that an operator could map, re-keying another Workspace's records into theirs.
 */
function isWorkspaceDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/**
 * Serializes migration read/plan/write/journal cycles per state root. Manual mapping's revision
 * check and the journal write must be one transaction: without this, two operators (or a boot-time
 * automatic pass) can both validate the same revision and then apply conflicting mappings.
 */
const migrationTails = new Map<string, Promise<void>>();
async function withMigrationLock<T>(store: StateStore, work: () => Promise<T>): Promise<T> {
  const previous = migrationTails.get(store.root) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(work);
  const tail = result.then(() => undefined, () => undefined);
  migrationTails.set(store.root, tail);
  try {
    return await result;
  } finally {
    if (migrationTails.get(store.root) === tail) migrationTails.delete(store.root);
  }
}

/** Lists the filename keys of a collection; `StateStore.list` returns records, not keys. */
async function collectionKeys(root: string, collection: string): Promise<string[]> {
  try {
    return (await readdir(join(root, collection)))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Which legacy project owns each Workspace, under the one-owner-per-Workspace ruling. Both
 * enforcement sites — `resolveMapping`'s automatic pass and `mapLegacyProject`'s authorization —
 * derive "already spoken for" from this single helper, because expressing the rule twice is how
 * they previously diverged: the automatic pass checked `mapped` alone and auto-assigned a Workspace
 * that a manual-only ghost owner still held.
 *
 * The union of `manual`, `automatic`, and `mapped` is the correct basis, not `mapped` alone. A
 * mapped owner whose last record was deleted drops out of discovery and therefore out of `mapped`,
 * but its re-keyed collections still sit under that Workspace's digest, so it still holds the Workspace.
 */
export function workspaceOwners(journal: { manual: Record<string, string>; mapped: Record<string, string>; automatic?: Record<string, string> }): Map<string, string> {
  const owners = new Map<string, string>();
  // Every applied mapping holds its Workspace, including an automatic owner whose records were
  // later deleted. `mapped` is applied last so a derived mapping names the owner when maps agree.
  for (const [legacyProjectId, workspaceId] of [
    ...Object.entries(journal.manual),
    ...Object.entries(journal.automatic ?? {}),
    ...Object.entries(journal.mapped),
  ]) {
    owners.set(workspaceId, legacyProjectId);
  }
  return owners;
}

/** Revision over the mapping state only, so unrelated counters never invalidate an operator's draft. */
function migrationRevision(input: { mapped: Record<string, string>; manual: Record<string, string>; unmapped: string[]; candidates: Record<string, string[]> }): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

export async function readMigrationJournal(store: StateStore): Promise<WorkspaceMigrationReport | null> {
  return store.read<WorkspaceMigrationReport>(JOURNAL_COLLECTION, JOURNAL_ID);
}

/**
 * Copies the state directory to a sibling `<name>-backup-<timestamp>` directory. Sibling, not
 * nested, so the copy can never recurse into itself; a numeric suffix keeps two runs in the same
 * second from overwriting each other's backup.
 */
async function backupStateDir(root: string, now: string): Promise<string> {
  const stamp = now.replace(/[:.]/g, "-");
  const parent = dirname(root);
  const base = join(parent, `${basename(root)}-backup-${stamp}`);
  for (let attempt = 0; ; attempt++) {
    const destination = attempt === 0 ? base : `${base}-${attempt}`;
    try {
      await cp(root, destination, { recursive: true, errorOnExist: true, force: false });
      return destination;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_FS_CP_EEXIST" || (error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
}

/** Pages every non-background Paseo Workspace. Background Workspaces can never own managed history. */
async function listPaseoWorkspaces(paseo: PaseoApi, pageSize: number): Promise<PaseoWorkspace[]> {
  const entries: PaseoWorkspace[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({ includeBackground: false, page: { limit: pageSize, ...(cursor ? { cursor } : {}) } });
    for (const entry of page.entries) if (!entry.background) entries.push(entry);
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return entries;
}

/**
 * Exact directory match only. The Paseo `workspaceDirectory` is checked first because it is the
 * Workspace's own execution directory; `projectRootPath` is shared by every worktree of a project,
 * so it is only consulted when no Workspace directory matched — and several hits there stay
 * ambiguous rather than becoming a guess.
 */
function matchWorkspaces(repoPath: string, workspaces: PaseoWorkspace[]): string[] {
  const target = resolve(repoPath);
  const byDirectory = workspaces.filter((workspace) => workspace.workspaceDirectory && resolve(workspace.workspaceDirectory) === target);
  if (byDirectory.length) return byDirectory.map((workspace) => workspace.id);
  return workspaces.filter((workspace) => workspace.projectRootPath && resolve(workspace.projectRootPath) === target).map((workspace) => workspace.id);
}

/**
 * Every legacy owner identity in the state directory: the persisted `projects` configs (which carry
 * the `repoPath` matching depends on) plus any owner ID referenced by an owner-bearing record —
 * including the composite-key collections (`nightly`, `nightly-locks`, `maintenance-runs`), whose
 * owner may appear nowhere else. An owner with no persisted `repoPath` can never be matched
 * automatically and waits for a manual mapping, but it must still be *discovered*: an undiscovered
 * owner is invisible to the mapping UI and unprotected from another owner's prefix match.
 *
 * A record that already carries `workspaceId` is skipped entirely — it is Workspace-era state, and
 * its key segment is a `workspaceStateKey` digest rather than an owner identity. Older owner-less
 * `nightly-locks` records have only the key to go on, so a key-derived candidate that *looks* like
 * a digest (64 lowercase hex characters) is rejected outright: registering one would invent a
 * phantom legacy project that an operator could then map, re-keying another Workspace's lock.
 */
async function discoverLegacyProjects(store: StateStore, root: string): Promise<LegacyProject[]> {
  const projects = new Map<string, LegacyProject>();
  for (const config of await store.list<{ id?: string; repoPath?: string }>("projects")) {
    if (config.id) projects.set(config.id, { id: config.id, repoPath: config.repoPath?.trim() || null });
  }
  const noteOwner = (owner: unknown) => {
    if (typeof owner !== "string" || !owner) return;
    if (!projects.has(owner)) projects.set(owner, { id: owner, repoPath: null });
  };
  for (const goal of await store.list<GoalRecord>("goals")) if (!goal.workspaceId) noteOwner(goal.projectId);
  for (const collection of OWNER_COLLECTIONS) {
    for (const record of await store.list<OwnedRecord>(collection)) if (!record.workspaceId) noteOwner(record.projectId);
  }
  for (const record of await store.list<OwnedRecord & { scope?: string }>("memories")) {
    if (record.scope !== "global" && !record.workspaceId) noteOwner(record.projectId);
  }
  // Owner identity is read from record fields, never from a bare filename key: a Workspace-derived
  // key is already a `workspaceStateKey` digest (and `recoverState` hashes even a legacy owner), so
  // treating keys as identities would invent a legacy project per digest.
  for (const record of await store.list<OwnedRecord>("rsi-cycles")) if (!record.workspaceId) noteOwner(record.projectId);
  for (const { collection, prefix, suffix } of COMPOSITE_KEY_COLLECTIONS) {
    for (const key of await collectionKeys(root, collection)) {
      const record = await store.read<OwnedRecord>(collection, key);
      if (!record || record.workspaceId) continue;
      noteOwner(record.projectId);
      // Only the key is left for a record that carries no `projectId` (notably an older
      // `nightly-locks` row). A digest-shaped segment is a Workspace key, never a project identity.
      if (!record.projectId) {
        const candidate = keyOwnerCandidate(key, prefix, suffix);
        if (candidate && !isWorkspaceDigest(candidate)) noteOwner(candidate);
      }
    }
  }
  return [...projects.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The legacy owner segment of a composite key, or undefined when the key does not have that shape.
 * `nightly`/`nightly-locks` keys are `<owner>-<dateKey>`, and a dateKey is always `YYYY-MM-DD` or
 * `YYYY-Www`, so the owner is everything before the last date-shaped suffix.
 */
function keyOwnerCandidate(key: string, prefix: string, suffix: RegExp): string | undefined {
  if (!key.startsWith(prefix)) return undefined;
  const rest = key.slice(prefix.length);
  const match = suffix.exec(rest);
  if (!match || !match.index) return undefined;
  return rest.slice(0, match.index);
}

/**
 * Collections whose filename key embeds the owner identity. `suffix` matches the trailing
 * non-owner part, so the owner segment is everything before it.
 */
const COMPOSITE_KEY_COLLECTIONS: Array<{ collection: string; prefix: string; suffix: RegExp }> = [
  { collection: "nightly", prefix: "", suffix: /-\d{4}-(?:\d{2}-\d{2}|W\d{2}|\d{2})$/ },
  { collection: "nightly-locks", prefix: "", suffix: /-\d{4}-(?:\d{2}-\d{2}|W\d{2}|\d{2})$/ },
  { collection: "maintenance-runs", prefix: "maintenance_", suffix: /_(?:weekly|monthly)_/ },
];

/**
 * Resolves legacy owners onto Workspaces. Manual mappings from the journal are applied verbatim and
 * are never re-derived, so an operator decision survives every later automatic rerun.
 *
 * One owner per Workspace: a Workspace claimed by an operator mapping, or matched by more than one
 * legacy project, is not auto-assigned to any of them. The second project's re-keyed collections
 * would otherwise collide with the first's on every Workspace-derived filename key, so a
 * many-to-one candidate is journaled and left for an explicit operator decision instead.
 *
 * The taken-Workspace check goes through `workspaceOwners`, the same helper `mapLegacyProject`
 * uses, so the automatic pass and the operator path can never disagree about which Workspaces are
 * already spoken for.
 */
function resolveMapping(legacy: LegacyProject[], workspaces: PaseoWorkspace[], manual: Record<string, string>, appliedAutomatic: Record<string, string> = {}): { mapped: Record<string, string>; unmapped: string[]; candidates: Record<string, string[]>; automatic: Record<string, string> } {
  const mapped: Record<string, string> = {};
  const automatic: Record<string, string> = { ...appliedAutomatic };
  const unmapped: string[] = [];
  const candidates: Record<string, string[]> = {};

  const unmatched = new Map<string, string[]>();
  for (const project of legacy) {
    const operator = manual[project.id];
    if (operator) { mapped[project.id] = operator; continue; }
    const applied = appliedAutomatic[project.id];
    if (applied) { mapped[project.id] = applied; continue; }
    unmatched.set(project.id, project.repoPath ? matchWorkspaces(project.repoPath, workspaces) : []);
  }

  // Every Workspace already spoken for, including by a manual or automatic mapping whose owner is
  // no longer discoverable; such a Workspace can never be auto-assigned to another legacy project.
  const taken = workspaceOwners({ manual, automatic, mapped });
  const claims = new Map<string, string[]>();
  for (const [projectId, matches] of unmatched) {
    if (matches.length !== 1) continue;
    if (taken.has(matches[0])) continue;
    claims.set(matches[0], [...(claims.get(matches[0]) ?? []), projectId]);
  }

  for (const [projectId, matches] of unmatched) {
    const sole = matches.length === 1 ? matches[0] : null;
    if (sole && claims.get(sole)?.length === 1) {
      mapped[projectId] = sole;
      automatic[projectId] = sole;
      continue;
    }
    unmapped.push(projectId);
    if (matches.length) candidates[projectId] = [...matches].sort();
  }
  return { mapped, unmapped: unmapped.sort(), candidates, automatic };
}

/** Rewrites an owner-bearing record, keeping the legacy `projectId` for the transition window. */
function withOwner<T extends OwnedRecord>(record: T, workspaceId: string): T {
  return { ...record, workspaceId };
}

/**
 * Builds every pending change without touching disk, so the backup can be taken before the first
 * write and a no-op run can skip it entirely.
 */
async function planBackfill(store: StateStore, root: string, mapping: Record<string, string>, owners: string[]): Promise<PlanItem[]> {
  const plan: PlanItem[] = [];

  // Goals are the ownership root: a backfilled Goal is promoted to schema v2 so `goalOwnerId` and
  // every Workspace-scoped read agree on its owner, while the legacy `projectId` is retained.
  const goalOwner = new Map<string, string>();
  for (const goal of await store.list<GoalRecord>("goals")) {
    const existing = goal.workspaceId;
    if (existing) { goalOwner.set(goal.id, existing); continue; }
    const workspaceId = migrationOwnerId(goal, mapping);
    if (!workspaceId) continue;
    goalOwner.set(goal.id, workspaceId);
    plan.push({ kind: "write", collection: "goals", id: goal.id, value: { ...goal, schemaVersion: 2, workspaceId } });
  }

  for (const collection of OWNER_COLLECTIONS) {
    for (const record of await store.list<OwnedRecord & { id?: string }>(collection)) {
      if (!record.id || record.workspaceId) continue;
      const workspaceId = migrationOwnerId(record, mapping);
      if (workspaceId) plan.push({ kind: "write", collection, id: record.id, value: withOwner(record, workspaceId) });
    }
  }

  // Project memory gains an owner and re-points its `projects` provenance; global memory belongs to
  // no single Workspace and is never rewritten.
  for (const record of await store.list<OwnedRecord & { id?: string; scope?: string; projects?: string[] }>("memories")) {
    if (!record.id || record.scope === "global") continue;
    const workspaceId = migrationOwnerId(record, mapping);
    if (!workspaceId) continue;
    const projects = [...new Set((record.projects ?? []).map((entry) => mapping[entry] ?? entry))];
    const next = { ...withOwner(record, workspaceId), projects };
    if (stableStringify(next) !== stableStringify(record)) plan.push({ kind: "write", collection: "memories", id: record.id, value: next });
  }

  for (const { collection, field } of GOAL_OWNED_COLLECTIONS) {
    for (const key of await collectionKeys(root, collection)) {
      const record = await store.read<Record<string, unknown>>(collection, key);
      if (!record || record[field]) continue;
      const workspaceId = typeof record.goalId === "string" ? goalOwner.get(record.goalId) : undefined;
      if (workspaceId) plan.push({ kind: "write", collection, id: key, value: { ...record, [field]: workspaceId } });
    }
  }

  // Events record their owner in `details`; an event without one still resolves through its Goal on
  // read, so only an explicit legacy `details.projectId` is backfilled here.
  for (const key of await collectionKeys(root, "events")) {
    const event = await store.read<{ details?: Record<string, unknown> }>("events", key);
    const details = event?.details;
    if (!event || !details || typeof details.projectId !== "string" || details.workspaceId) continue;
    const workspaceId = mapping[details.projectId];
    if (workspaceId) plan.push({ kind: "write", collection: "events", id: key, value: { ...event, details: { ...details, workspaceId } } });
  }

  plan.push(...await planRekeys(store, root, mapping, owners));
  return plan;
}

/**
 * Re-keys every collection whose filename key is derived from a Workspace identity. Legacy keys are
 * raw project IDs; the migrated key is always a `workspaceStateKey` digest, because Workspace IDs
 * are opaque and may be path-like. The record's own `id` field is re-keyed with it so the two never
 * disagree.
 *
 * Owner resolution is record-first: a record's own `projectId` is authoritative, and the key prefix
 * is only a fallback for records that carry none (notably `nightly-locks`). The fallback matches
 * against *all* discovered legacy owners — mapped and unmapped — and a key whose best owner is
 * unmapped is left untouched. Matching only the mapped set would let a mapped owner's prefix
 * (`proj-`) swallow an unmapped owner's keys (`proj-two-…`) and move another project's history into
 * the wrong Workspace.
 *
 * A target key that already holds a record is never overwritten: it becomes a conflict, the source
 * record stays on its legacy key with `workspaceId` backfilled in place (so it remains discoverable
 * in the scoped snapshot), and `rsi-cycles` additionally merges the two by latest `nextScanAt`.
 */
async function planRekeys(store: StateStore, root: string, mapping: Record<string, string>, owners: string[]): Promise<PlanItem[]> {
  const plan: PlanItem[] = [];
  // Two plan items must never target one filename: the occupancy check reads the pre-migration
  // tree, so a second claim on the same key would silently overwrite the first.
  const claimed = new Set<string>();
  /**
   * The value a key will hold once the plan is applied: a pending write/re-key wins over the
   * on-disk record. Conflict handling must merge against *this*, not the stale pre-migration
   * record — otherwise a second claim on an already-claimed target overwrites the first and can
   * shorten a cooldown back to the losing side's date.
   */
  const pending = new Map<string, unknown>();
  const currentValue = async (collection: string, key: string): Promise<OwnedRecord | null> => {
    const slot = `${collection}/${key}`;
    if (pending.has(slot)) return pending.get(slot) as OwnedRecord | null;
    return store.read<OwnedRecord>(collection, key);
  };
  /** Records a planned write and keeps `pending` in step so later planning sees it. */
  const write = (collection: string, id: string, value: unknown): PlanItem => {
    pending.set(`${collection}/${id}`, value);
    return { kind: "write", collection, id, value };
  };
  /**
   * Plans one re-key, or a conflict when the target filename is taken. A conflict is never
   * destructive: `onConflict` decides what the preserved source (and, for `rsi-cycles`, the merged
   * target) should hold, and the source stays on its own key with its `workspaceId` backfilled so
   * the scoped snapshot still finds it instead of silently dropping a Workspace's history.
   */
  const add = async (collection: string, from: string, to: string, value: unknown, onConflict: (target: OwnedRecord | null) => PlanItem[]) => {
    if (to === from) return;
    const alreadyClaimed = claimed.has(`${collection}/${to}`);
    const occupant = await currentValue(collection, to);
    if (alreadyClaimed || occupant) {
      plan.push({ kind: "conflict", collection, from, to });
      plan.push(...onConflict(occupant));
      return;
    }
    claimed.add(`${collection}/${to}`);
    pending.set(`${collection}/${to}`, value);
    pending.set(`${collection}/${from}`, null);
    plan.push({ kind: "rekey", collection, from, to, value });
  };
  /**
   * The legacy owner of a composite key, longest match wins. All discovered owners are candidates,
   * so an unmapped owner can shadow a mapped one — `mapped: false` then means "leave this key
   * alone", which is what protects `proj-two`'s keys from `proj`'s prefix.
   */
  const ownerOfKey = (key: string, prefixOf: (legacyProjectId: string) => string): { legacyProjectId: string; prefix: string; workspaceId?: string } | null => {
    let best: { legacyProjectId: string; prefix: string; workspaceId?: string } | null = null;
    for (const legacyProjectId of owners) {
      const prefix = prefixOf(legacyProjectId);
      if (!key.startsWith(prefix)) continue;
      if (!best || prefix.length > best.prefix.length) best = { legacyProjectId, prefix, workspaceId: mapping[legacyProjectId] };
    }
    return best;
  };
  /**
   * Record-first owner for a composite-key collection, plus the length of the key's owner segment.
   * The record's own `projectId` decides the Workspace; the key only supplies the suffix to splice
   * after the new digest. Falls back to the key prefix only for records that name no owner.
   *
   * Three distinct outcomes: `null` (not ours, leave the key alone), `{ workspaceId, prefix }`
   * (re-key), or `{ workspaceId, prefix: null }` (owner known but the key has no recoverable
   * suffix — backfill in place rather than fabricate one).
   */
  const resolveOwner = (record: OwnedRecord, key: string, prefixOf: (legacyProjectId: string) => string, ownerSegment: (key: string) => string | null): { workspaceId: string; prefix: string | null } | null => {
    if (record.projectId) {
      const workspaceId = mapping[record.projectId];
      if (!workspaceId) return null;
      // Prefer the key's own owner segment: the record may name an owner the key does not spell
      // (`proj-2026-11-30` owned by `proj-two`), and splicing after the record's own prefix would
      // then corrupt the suffix.
      const own = prefixOf(record.projectId);
      if (key.startsWith(own)) return { workspaceId, prefix: own };
      const segment = ownerSegment(key);
      return { workspaceId, prefix: segment === null ? null : prefixOf(segment) };
    }
    const byKey = ownerOfKey(key, prefixOf);
    if (!byKey?.workspaceId) return null;
    return { workspaceId: byKey.workspaceId, prefix: byKey.prefix };
  };

  for (const collection of ["rsi-cycles", "rsi-schedule"]) {
    for (const [legacyProjectId, workspaceId] of Object.entries(mapping)) {
      const to = workspaceStateKey(workspaceId);
      // Both legacy spellings: a raw project ID written by the pre-Workspace code, and the digest
      // `recoverState` already writes for an unmapped Goal's legacy owner.
      for (const from of [legacyProjectId, workspaceStateKey(legacyProjectId)]) {
        if (!isStateKey(from)) continue;
        const record = await store.read<OwnedRecord>(collection, from);
        if (!record) continue;
        if (collection === "rsi-schedule") {
          // A schedule holds only `lastWeekly`/`lastMonthly` bookkeeping with no ordering field to
          // merge on, so a conflict just preserves the source in place (unchanged, so a rerun is a
          // no-op rather than a rewrite).
          await add(collection, from, to, record, () => changedOnly(record, [write(collection, from, record)]));
          continue;
        }
        await add(collection, from, to, withOwner(record, workspaceId), (target) => {
          // Merge rather than discard, against the plan's current target so an already-claimed
          // target is never overwritten: every field takes its safest value, so a cooldown is
          // never shortened and no in-flight lease or failure count is dropped.
          const merged = mergeCycles(target ?? {}, record, workspaceId);
          const preserved = { ...withOwner(record, workspaceId), nextScanAt: merged.nextScanAt };
          return [
            ...changedOnly(target, [write(collection, to, merged)]),
            ...changedOnly(record, [write(collection, from, preserved)]),
          ];
        });
      }
    }
  }

  for (const { collection, prefix: keyPrefix, suffix } of COMPOSITE_KEY_COLLECTIONS) {
    const prefixOf = (legacyProjectId: string) => `${keyPrefix}${legacyProjectId}${keyPrefix ? "_" : "-"}`;
    const ownerSegment = (key: string) => keyOwnerCandidate(key, keyPrefix, suffix) ?? null;
    for (const key of await collectionKeys(root, collection)) {
      const record = await store.read<OwnedRecord & { id?: string }>(collection, key);
      if (!record || record.workspaceId) continue;
      const owner = resolveOwner(record, key, prefixOf, ownerSegment);
      if (!owner) continue;
      // No recoverable owner segment: keep the key and just backfill the owner, so the record stays
      // discoverable in the scoped snapshot without a fabricated suffix.
      if (owner.prefix === null || !key.startsWith(owner.prefix)) {
        plan.push({ kind: "write", collection, id: key, value: withOwner(record, owner.workspaceId) });
        continue;
      }
      const to = `${keyPrefix}${workspaceStateKey(owner.workspaceId)}${keyPrefix ? "_" : "-"}${key.slice(owner.prefix.length)}`;
      // `nightly-locks` has no `workspaceId` field in its own shape, but backfilling one is
      // harmless and keeps the conflict-preservation path uniform.
      await add(collection, key, to, { ...withOwner(record, owner.workspaceId), id: to },
        // On conflict the source keeps its own key, so it keeps its own `id` too.
        () => {
          const preserved = { ...withOwner(record, owner.workspaceId), id: key };
          return changedOnly(record, [write(collection, key, preserved)]);
        });
    }
  }

  return plan;
}

/** A planned write, dropped when the record would be byte-identical to what is already there. */
function changedOnly(current: unknown, items: PlanItem[]): PlanItem[] {
  return items.filter((item) => item.kind !== "write" || stableStringify(item.value) !== stableStringify(current));
}

type CycleRecord = OwnedRecord & {
  nextScanAt?: string; lastMergedAt?: string; lastStartedAt?: string; leaseExpiresAt?: string;
  failures?: number; running?: boolean; lastStatus?: string;
};

/** The later of two optional ISO instants; undefined only when both are absent. */
function latest(a?: string, b?: string): string | undefined {
  return [a, b].filter((value): value is string => Boolean(value)).sort().pop();
}

/**
 * Merges a conflicting `rsi-cycles` pair field by field, each toward the *safer* value rather than
 * taking one side wholesale. Picking a winning record would discard the loser's state: a higher
 * failure count, an in-flight lease, or a later cooldown could all vanish depending on which
 * spelling happened to be planned first.
 *
 * - `nextScanAt`, `lastStartedAt`, `leaseExpiresAt`, `lastMergedAt`: the later instant, so a
 *   cooldown or lease is never shortened and merge history is not lost.
 * - `failures`: the higher count, so a backoff is never reset.
 * - `running`: true when either side is, so an in-flight scan is never declared idle.
 * - `lastStatus`: follows whichever side owns the winning `nextScanAt`, so the status matches the
 *   schedule it describes.
 */
function mergeCycles(target: OwnedRecord, source: OwnedRecord, workspaceId: string): CycleRecord {
  const a = target as CycleRecord;
  const b = source as CycleRecord;
  const nextScanAt = latest(a.nextScanAt, b.nextScanAt);
  const statusFrom = nextScanAt && b.nextScanAt === nextScanAt && a.nextScanAt !== nextScanAt ? b : a;
  return {
    ...a,
    ...b,
    workspaceId,
    ...(nextScanAt ? { nextScanAt } : {}),
    failures: Math.max(a.failures ?? 0, b.failures ?? 0),
    running: Boolean(a.running || b.running),
    ...(statusFrom.lastStatus ? { lastStatus: statusFrom.lastStatus } : {}),
    ...(latest(a.lastStartedAt, b.lastStartedAt) ? { lastStartedAt: latest(a.lastStartedAt, b.lastStartedAt) } : {}),
    ...(latest(a.leaseExpiresAt, b.leaseExpiresAt) ? { leaseExpiresAt: latest(a.leaseExpiresAt, b.leaseExpiresAt) } : {}),
    ...(latest(a.lastMergedAt, b.lastMergedAt) ? { lastMergedAt: latest(a.lastMergedAt, b.lastMergedAt) } : {}),
  };
}

async function applyPlan(store: StateStore, plan: PlanItem[]): Promise<{ changed: Record<string, number>; rekeyed: MigrationRekey[]; conflicts: MigrationRekey[] }> {
  const changed: Record<string, number> = {};
  const rekeyed: MigrationRekey[] = [];
  const conflicts: MigrationRekey[] = [];
  const bump = (collection: string) => { changed[collection] = (changed[collection] ?? 0) + 1; };
  for (const item of plan) {
    if (item.kind === "conflict") { conflicts.push({ collection: item.collection, from: item.from, to: item.to }); continue; }
    if (item.kind === "write") { await store.write(item.collection, item.id, item.value); bump(item.collection); continue; }
    // Write the migrated key before dropping the legacy one, so a crash between the two leaves a
    // duplicate (re-detected and skipped as a conflict) rather than a lost record.
    await store.write(item.collection, item.to, item.value);
    await store.delete(item.collection, item.from);
    rekeyed.push({ collection: item.collection, from: item.from, to: item.to });
    bump(item.collection);
  }
  return { changed, rekeyed, conflicts };
}

/** Applies a resolved mapping: backup (only if something changes), backfill, re-key, journal. */
async function runMigration(input: {
  store: StateStore; root: string; startedAt: string; now: string;
  mapped: Record<string, string>; unmapped: string[]; candidates: Record<string, string[]>; manual: Record<string, string>;
  automatic: Record<string, string>; previousBackupDir?: string | null;
  owners: string[];
}): Promise<WorkspaceMigrationReport> {
  const plan = await planBackfill(input.store, input.root, input.mapped, input.owners);
  const writes = plan.filter((item) => item.kind !== "conflict");
  const backupDir = writes.length ? await backupStateDir(input.root, input.now) : input.previousBackupDir ?? null;
  const { changed, rekeyed, conflicts } = await applyPlan(input.store, plan);
  const report: WorkspaceMigrationReport = {
    schemaVersion: 1,
    revision: migrationRevision({ mapped: input.mapped, manual: input.manual, unmapped: input.unmapped, candidates: input.candidates }),
    startedAt: input.startedAt,
    finishedAt: input.now,
    mapped: input.mapped,
    unmapped: input.unmapped,
    candidates: input.candidates,
    manual: input.manual,
    automatic: input.automatic,
    changedGoals: changed.goals ?? 0,
    changed,
    rekeyed,
    conflicts,
    backupDir,
  };
  await input.store.write(JOURNAL_COLLECTION, JOURNAL_ID, report);
  return report;
}

/** Guards against a backup of the wrong tree when the caller's root and the store disagree. */
function migrationRoot(store: StateStore, root: string): string {
  const resolved = resolve(root || store.root);
  if (resolved !== store.root) throw new DomainError("INVALID_INPUT", "Migration root must be the state store root");
  return resolved;
}

/**
 * Automatic migration pass. Safe to run on every boot: it re-derives the mapping, keeps operator
 * mappings sticky, writes only records whose value changes, and takes no backup when nothing does.
 */
export async function migrateWorkspaceState(input: { store: StateStore; paseo: PaseoApi; root: string; now?: () => string; listPageSize?: number }): Promise<WorkspaceMigrationReport> {
  return withMigrationLock(input.store, async () => {
    const now = input.now ?? (() => new Date().toISOString());
    const startedAt = now();
    const root = migrationRoot(input.store, input.root);
    const previous = await readMigrationJournal(input.store);
    const manual = previous?.manual ?? {};
    // Journals written before automatic mappings became sticky still have enough information in
    // `mapped`: every non-manual entry was an applied automatic decision.
    const automatic = { ...previous?.automatic };
    for (const [legacyProjectId, workspaceId] of Object.entries(previous?.mapped ?? {})) {
      if (!manual[legacyProjectId]) automatic[legacyProjectId] = workspaceId;
    }
    const workspaces = await listPaseoWorkspaces(input.paseo, input.listPageSize ?? DEFAULT_LIST_PAGE_SIZE);
    const legacy = await discoverLegacyProjects(input.store, root);
    const resolved = resolveMapping(legacy, workspaces, manual, automatic);
    return runMigration({
      store: input.store, root, startedAt, now: now(), ...resolved, manual,
      previousBackupDir: previous?.backupDir, owners: legacy.map((project) => project.id),
    });
  });
}

/**
 * Operator mapping for a legacy project the automatic pass refused to guess. Authorization is four
 * checks: the caller holds the current journal revision, the target Workspace is already bound in
 * the registry (which proves it passed Paseo resolution and is not a background Workspace), the
 * legacy project is genuinely still unmapped (a mapped owner is never silently remapped, because
 * its records have already moved), and the Workspace is not already owned by another legacy project
 * — one owner per Workspace, so an operator cannot create the many-to-one mapping the automatic
 * pass refuses to create.
 */
export async function mapLegacyProject(input: { store: StateStore; registry: WorkspaceRegistryLike; legacyProjectId: string; workspaceId: string; revision: string; now?: () => string }): Promise<WorkspaceMigrationReport> {
  return withMigrationLock(input.store, async () => {
    const now = input.now ?? (() => new Date().toISOString());
    const startedAt = now();
    const journal = await readMigrationJournal(input.store);
    if (!journal) throw new DomainError("INVALID_INPUT", "Run the Workspace migration before mapping a legacy project");
    if (input.revision !== journal.revision) throw new DomainError("INVALID_INPUT", "Migration state changed elsewhere; reload before mapping");
    if (journal.mapped[input.legacyProjectId]) throw new DomainError("INVALID_INPUT", `Legacy project is already mapped: ${input.legacyProjectId}`);
    if (!journal.unmapped.includes(input.legacyProjectId)) throw new DomainError("INVALID_INPUT", `Unknown legacy project: ${input.legacyProjectId}`);
    // Shared with `resolveMapping` so the operator path and the automatic pass enforce exactly the
    // same one-owner rule across manual, automatic, and derived mappings.
    const owner = workspaceOwners(journal).get(input.workspaceId);
    if (owner) throw new DomainError("INVALID_INPUT", `Workspace ${input.workspaceId} already owns legacy project ${owner}; a Workspace can own only one`);
    if (!(await input.registry.get(input.workspaceId))) throw new DomainError("NOT_FOUND", `Unknown workspace: ${input.workspaceId}`);

    const manual = { ...journal.manual, [input.legacyProjectId]: input.workspaceId };
    const mapped = { ...journal.mapped, [input.legacyProjectId]: input.workspaceId };
    const automatic = { ...journal.automatic };
    delete automatic[input.legacyProjectId];
    const unmapped = journal.unmapped.filter((id) => id !== input.legacyProjectId);
    const { [input.legacyProjectId]: _dropped, ...candidates } = journal.candidates ?? {};
    // The owner set is the journal's own view: every mapped and still-unmapped legacy project, so a
    // prefix fallback during this run still protects the owners it did not map.
    const owners = [...new Set([...Object.keys(mapped), ...unmapped])];
    return runMigration({
      store: input.store, root: input.store.root, startedAt, now: now(), mapped, unmapped, candidates,
      manual, automatic, previousBackupDir: journal.backupDir, owners,
    });
  });
}
