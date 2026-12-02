import { createHash } from "node:crypto";
import { cp, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { PaseoApi } from "../paseo-types";
import type { WorkspaceConfig } from "../../shared/workspace";
import { DomainError } from "../errors";
import { stableStringify } from "../host-settings";
import { workspaceStateKey } from "../workspaces/key";
import { StateStore } from "../state/store";
import { withStateMigrationLock } from "../state/migration-lock";
import { parseProjectScope, projectScope, type ProjectConfig } from "../../shared/project";

/**
 * Project-scope migration.
 *
 * The plugin used to manage one Paseo Workspace at a time. It now manages one Paseo Project at a
 * time, and every stored owner field (`workspaceId`, `ownerWorkspaceId`, `details.workspaceId`)
 * has to move from the old Workspace identity to the Project scope that contains it.
 *
 * Four invariants hold, matching the invariants of the legacy migration it follows:
 *
 * 1. Backed up. The state directory is copied to a sibling directory before the first write, so the
 *    whole re-owning is reversible. A run that changes nothing takes no backup.
 * 2. Journaled. `meta/project-scope-migration` records the mapping, the orphans, and the
 *    conflicts, plus a revision. A rerun over a migrated directory reports zero changes.
 * 3. Idempotent. Only records whose value would actually change are written.
 * 4. Never guesses. A Workspace maps to a Project only through the host's own `projectId` on that
 *    Workspace, or through the `paseoProjectId` the host already wrote into the persisted
 *    Workspace configuration. Nothing infers a Project from a directory path.
 *
 * The run context is deliberately untouched: a run's `workspaceId` is the ephemeral, isolated
 * Paseo Workspace the agent executed in, and it stays exactly that. Only the management scope
 * moves.
 */

const JOURNAL_COLLECTION = "meta";
const JOURNAL_ID = "project-scope-migration";
const WORKSPACE_CONFIG_COLLECTION = "workspace-configs";
const PROJECT_CONFIG_COLLECTION = "project-configs";
const DEFAULT_LIST_PAGE_SIZE = 50;

export type ProjectScopeMigrationReport = {
  schemaVersion: 1;
  revision: string;
  startedAt: string;
  finishedAt: string;
  /** Old Workspace ID to new Project scope, for every Workspace the host could place. */
  mapped: Record<string, string>;
  /** Workspace IDs the host could not place in a Project. Their records stay read-only. */
  orphans: string[];
  /** Project scope to the Workspace IDs that claimed it, when more than one did. */
  conflicts: Record<string, string[]>;
  /** Records written per collection in this run. */
  changed: Record<string, number>;
  /** Last sibling backup taken before a writing run; retained across later no-op runs. */
  backupDir: string | null;
};

type OwnedRecord = { id?: string; workspaceId?: string; ownerWorkspaceId?: string } & Record<string, unknown>;

/** Collections whose records carry their owner in a `workspaceId` field. */
const OWNER_COLLECTIONS = [
  "goals",
  "lessons",
  "rsi-reports",
  "opportunities",
  "skill-proposals",
  "policy-suggestions",
  "memories",
  "nightly",
  "nightly-locks",
  "maintenance-runs",
  "rsi-cycles",
  "effects",
  "locks",
] as const;

/** Collections whose owner field is named differently. */
const RENAMED_OWNER_COLLECTIONS: Array<{ collection: string; field: "ownerWorkspaceId" }> = [
  { collection: "runs", field: "ownerWorkspaceId" },
];

/** Revision over the mapping state only, so unrelated counters never invalidate a draft. */
function migrationRevision(input: { mapped: Record<string, string>; orphans: string[]; conflicts: Record<string, string[]> }): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

export async function readProjectScopeJournal(store: StateStore): Promise<ProjectScopeMigrationReport | null> {
  return store.read<ProjectScopeMigrationReport>(JOURNAL_COLLECTION, JOURNAL_ID);
}

/**
 * Copies the state directory to a sibling `<name>-backup-<timestamp>` directory. Sibling, not
 * nested, so the copy can never recurse into itself.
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
async function listPaseoWorkspaces(paseo: PaseoApi, pageSize: number): Promise<Array<{ id: string; projectId: string }>> {
  const entries: Array<{ id: string; projectId: string }> = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({ includeBackground: false, page: { limit: pageSize, ...(cursor ? { cursor } : {}) } });
    for (const entry of page.entries) if (!entry.background && entry.projectId) entries.push({ id: entry.id, projectId: entry.projectId });
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return entries;
}

/** Lists the filename keys of a collection; `StateStore.list` returns records, not keys. */
async function collectionKeys(root: string, collection: string): Promise<string[]> {
  try {
    return (await readdir(join(root, collection))).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The Workspace to Project mapping, built only from host-supplied Project IDs.
 *
 * Two sources agree on the Project of a Workspace:
 *
 * - the host's live Workspace list, which carries `projectId` directly, and
 * - the persisted Workspace configuration, which the host wrote when the Workspace was bound.
 *
 * The second source is what keeps an archived Workspace mappable: the host no longer lists it, but
 * the plugin stored the host's own `paseoProjectId` at bind time. When the two sources disagree the
 * Workspace is treated as an orphan rather than guessed at.
 */
export function buildWorkspaceProjectMap(
  live: Array<{ id: string; projectId: string }>,
  persisted: WorkspaceConfig[],
): { mapped: Record<string, string>; orphans: string[] } {
  const fromHost = new Map(live.map((entry) => [entry.id, entry.projectId]));
  const fromConfig = new Map<string, string>();
  for (const config of persisted) {
    if (config.paseoProjectId) fromConfig.set(config.workspaceId, config.paseoProjectId);
  }
  const mapped: Record<string, string> = {};
  const orphans: string[] = [];
  const ids = new Set([...fromHost.keys(), ...fromConfig.keys()]);
  for (const id of [...ids].sort()) {
    const hostProject = fromHost.get(id);
    const configProject = fromConfig.get(id);
    if (hostProject && configProject && hostProject !== configProject) {
      // The host moved the Workspace to another Project after it was bound. Guessing either way
      // would move history across a boundary, so the Workspace stays an orphan.
      orphans.push(id);
      continue;
    }
    const projectId = hostProject ?? configProject;
    if (!projectId) {
      orphans.push(id);
      continue;
    }
    mapped[id] = projectScope(projectId);
  }
  return { mapped, orphans };
}

/**
 * The Project scopes claimed by more than one old Workspace.
 *
 * A conflict here is not automatically an error: two Workspaces of the same Project legitimately
 * shared one project before, and their histories merge into one scope. The conflict matters for
 * the configuration: two Workspaces can disagree about provider, automation mode, or cooldown, and
 * picking one silently would change the other one's confirmed behaviour.
 */
export function projectScopeConflicts(mapped: Record<string, string>): Record<string, string[]> {
  const byScope = new Map<string, string[]>();
  for (const [workspaceId, scope] of Object.entries(mapped)) {
    byScope.set(scope, [...(byScope.get(scope) ?? []), workspaceId]);
  }
  const conflicts: Record<string, string[]> = {};
  for (const [scope, workspaceIds] of byScope) {
    if (workspaceIds.length > 1) conflicts[scope] = workspaceIds.sort();
  }
  return conflicts;
}

/**
 * Compares the policy of two Workspace-era configurations.
 *
 * Only the fields that change behaviour are compared. Binding timestamps and the Workspace
 * identity itself are expected to differ and are not conflicts.
 */
export function configConflict(a: WorkspaceConfig, b: WorkspaceConfig): string | null {
  const fields = [
    "provider",
    "verificationProfile",
    "automationMode",
    "nightlyTime",
    "timezone",
    "vetoWindowMinutes",
    "mergeMethod",
    "rsiCooldownMinutes",
    "paused",
  ] as const;
  for (const field of fields) {
    if (stableStringify(a[field]) !== stableStringify(b[field])) return field;
  }
  if (stableStringify(a.rsiPolicy) !== stableStringify(b.rsiPolicy)) return "rsiPolicy";
  if (a.baseBranch !== b.baseBranch) return "baseBranch";
  return null;
}

/** The re-owned value of a record: its owner field moves to the Project scope. */
function withScope(record: OwnedRecord, field: string, scope: string): OwnedRecord {
  return { ...record, [field]: scope } as OwnedRecord;
}

function mergeNightlyLock(target: OwnedRecord | null, source: OwnedRecord, key: string): OwnedRecord {
  const targetRunning = target?.status === "running";
  const sourceRunning = source.status === "running";
  const active = sourceRunning ? source : targetRunning ? target! : target ?? source;
  return {
    ...target,
    ...source,
    ...active,
    id: key,
    workspaceId: source.workspaceId ?? target?.workspaceId,
    status: targetRunning || sourceRunning ? "running" : active.status,
    ...(target?.startedAt && source.startedAt
      ? { startedAt: target.startedAt < source.startedAt ? target.startedAt : source.startedAt }
      : {}),
    ...(target?.leaseExpiresAt && source.leaseExpiresAt
      ? { leaseExpiresAt: target.leaseExpiresAt > source.leaseExpiresAt ? target.leaseExpiresAt : source.leaseExpiresAt }
      : {}),
  };
}

/**
 * Rewrites the filename key of a record whose key embeds the old owner's storage digest.
 *
 * Several collections derive their filename from the owner's identity (`nightly`, `nightly-locks`,
 * `maintenance-runs`, `rsi-cycles`). Re-owning the record without re-keying it would leave two
 * records for one Project under two keys, so the digest is swapped in place.
 */
export function rekeyForScope(key: string, oldOwner: string, scope: string): string | null {
  const digest = workspaceStateKey(oldOwner);
  if (!key.includes(digest)) return null;
  return key.replaceAll(digest, workspaceStateKey(scope));
}

/**
 * Runs the Project-scope migration.
 *
 * `paseo` is optional: without a reachable host the migration can still use the persisted
 * `paseoProjectId` values, but every Workspace the host has to confirm stays an orphan.
 */
export async function migrateToProjectScope(input: {
  store: StateStore;
  globalStore?: StateStore;
  paseo?: PaseoApi | null;
  root: string;
  defaultBranch?: string;
  now?: () => string;
  listPageSize?: number;
}): Promise<ProjectScopeMigrationReport> {
  if (resolve(input.root) !== input.store.root) throw new DomainError("INVALID_INPUT", "Migration root must be the state store root");
  return withStateMigrationLock(input.root, () => migrateToProjectScopeLocked(input));
}

async function migrateToProjectScopeLocked(input: {
  store: StateStore;
  globalStore?: StateStore;
  paseo?: PaseoApi | null;
  root: string;
  defaultBranch?: string;
  now?: () => string;
  listPageSize?: number;
}): Promise<ProjectScopeMigrationReport> {
  const clock = input.now ?? (() => new Date().toISOString());
  const pageSize = input.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
  const startedAt = clock();
  const store = input.store;
  // The journal keeps pointing at the last backup taken by a *writing* run, so an operator can
  // still find the rollback copy after a no-op run. A no-op run takes no new backup.
  const previousJournal = await readProjectScopeJournal(store);

  let live: Array<{ id: string; projectId: string }> = [];
  try {
    live = input.paseo ? await listPaseoWorkspaces(input.paseo, pageSize) : [];
  } catch {
    live = [];
  }
  const persisted = await store.list<WorkspaceConfig>(WORKSPACE_CONFIG_COLLECTION);
  const { mapped, orphans } = buildWorkspaceProjectMap(live, persisted);
  const conflicts = projectScopeConflicts(mapped);
  let hostProjects: Array<{ projectId: string; projectRootPath: string; projectKind: "directory" | "git" | "non_git" }> = [];
  try {
    hostProjects = (await input.paseo?.projects.list())?.projects.map((project) => ({
      projectId: project.projectId,
      projectRootPath: project.projectRootPath ?? "",
      projectKind: project.projectKind,
    })) ?? [];
  } catch {
    hostProjects = [];
  }
  const projectById = new Map(hostProjects.map((project) => [project.projectId, project]));

  const changed: Record<string, number> = {};
  const bump = (collection: string) => { changed[collection] = (changed[collection] ?? 0) + 1; };

  const ownerFieldByCollection = new Map<string, string>();
  for (const collection of OWNER_COLLECTIONS) ownerFieldByCollection.set(collection, "workspaceId");
  for (const entry of RENAMED_OWNER_COLLECTIONS) ownerFieldByCollection.set(entry.collection, entry.field);

  const plans: Array<{ collection: string; from: string; to: string; value: OwnedRecord }> = [];

  for (const [collection, field] of ownerFieldByCollection) {
    for (const key of await collectionKeys(input.root, collection)) {
      const record = await store.read<OwnedRecord>(collection, key);
      if (!record) continue;
      const owner = record[field];
      if (typeof owner !== "string" || !owner) continue;
      // A record already owned by a Project scope is done; it is never rewritten again.
      if (parseProjectScope(owner)) continue;
      const scope = mapped[owner];
      if (!scope) continue;
      const rekeyed = rekeyForScope(key, owner, scope);
      let value = withScope(record, field, scope);
      if (rekeyed && (collection === "nightly" || collection === "nightly-locks") && value.id === key) {
        value = { ...value, id: rekeyed };
      }
      if (stableStringify(value) === stableStringify(record) && rekeyed === null) continue;
      plans.push({ collection, from: key, to: rekeyed ?? key, value });
    }
  }

  // Events record their owner inside `details`.
  for (const key of await collectionKeys(input.root, "events")) {
    const event = await store.read<{ details?: Record<string, unknown> }>("events", key);
    const details = event?.details;
    if (!event || !details || typeof details.workspaceId !== "string") continue;
    const owner = details.workspaceId;
    if (parseProjectScope(owner)) continue;
    const scope = mapped[owner];
    if (!scope) continue;
    const value = { ...event, details: { ...details, workspaceId: scope } };
    if (stableStringify(value) === stableStringify(event)) continue;
    plans.push({ collection: "events", from: key, to: key, value: value as unknown as OwnedRecord });
  }

  const schedules = new Map<string, { from: string; to: string; sources: string[]; value: Record<string, string> }>();
  for (const [owner, scope] of Object.entries(mapped)) {
    const from = workspaceStateKey(owner);
    const to = workspaceStateKey(scope);
    if (from === to) continue;
    const schedule = await store.read<Record<string, string>>("rsi-schedule", from);
    if (!schedule) continue;
    const pending = schedules.get(to) ?? { from, to, sources: [], value: {} };
    pending.sources.push(from);
    for (const [field, value] of Object.entries(schedule)) {
      if (typeof value === "string" && (!pending.value[field] || value > pending.value[field])) pending.value[field] = value;
    }
    schedules.set(to, pending);
  }
  for (const schedule of schedules.values()) {
    const existing = await store.read<Record<string, string>>("rsi-schedule", schedule.to);
    for (const [field, value] of Object.entries(existing ?? {})) {
      if (typeof value === "string" && (!schedule.value[field] || value > schedule.value[field])) schedule.value[field] = value;
    }
    plans.push({ collection: "rsi-schedule", from: schedule.from, to: schedule.to, value: { ...schedule.value, __sourceKeys: schedule.sources } });
  }

  // Memory provenance points at the Projects a memory was learned from; it must be re-pointed at
  // the new scopes too, and de-duplicated so two sessions of one Project count as one Project.
  //
  // A global memory has no single owner, so only its provenance moves; a project memory is
  // re-owned by the Project scope that contains it.
  for (const record of await store.list<OwnedRecord & { scope?: string; projects?: string[] }>("memories")) {
    if (!record.id) continue;
    const isGlobal = record.scope === "global";
    const owner = record.workspaceId;
    const scope = !isGlobal && typeof owner === "string" && owner && !parseProjectScope(owner)
      ? (mapped[owner] ?? null)
      : null;
    const projects = [...new Set((record.projects ?? []).map((entry) => mapped[entry] ?? entry))];
    const value = { ...record, ...(scope ? { workspaceId: scope } : {}), projects };
    if (stableStringify(value) === stableStringify(record)) continue;
    plans.push({
      collection: "memories",
      from: record.id,
      to: record.id,
      value: value as OwnedRecord,
    });
  }

  const globalStore = input.globalStore && input.globalStore.root !== store.root ? input.globalStore : undefined;
  const globalMemoryPlans: Array<{ id: string; value: OwnedRecord }> = [];
  for (const record of await globalStore?.list<OwnedRecord & { scope?: string; projects?: string[] }>("memories") ?? []) {
    if (!record.id || record.scope !== "global") continue;
    const projects = [...new Set((record.projects ?? []).map((entry) => mapped[entry] ?? entry))];
    const value = { ...record, projects } as OwnedRecord;
    if (stableStringify(value) !== stableStringify(record)) globalMemoryPlans.push({ id: record.id, value });
  }

  let backupDir: string | null = previousJournal?.backupDir ?? null;
  let tookBackup = false;
  let globalBackupDir: string | null = null;
  if (plans.length > 0 || globalMemoryPlans.length > 0) {
    backupDir = await backupStateDir(input.root, startedAt);
    tookBackup = true;
    if (globalMemoryPlans.length > 0 && globalStore) globalBackupDir = await backupStateDir(globalStore.root, startedAt);
    await store.write(JOURNAL_COLLECTION, `${JOURNAL_ID}-pending`, {
      schemaVersion: 1,
      status: "prepared",
      startedAt,
      backupDir,
      globalRoot: globalStore?.root ?? null,
      globalBackupDir,
    });
  }
  if (plans.length > 0) {
    const claimed = new Set<string>();
    for (const plan of plans) {
      const slot = `${plan.collection}/${plan.to}`;
      if (plan.to !== plan.from && claimed.has(slot)) {
        if (plan.collection === "nightly-locks") {
          const target = await store.read<OwnedRecord>(plan.collection, plan.to);
          await store.write(plan.collection, plan.to, mergeNightlyLock(target, plan.value, plan.to));
          await store.delete(plan.collection, plan.from);
          bump(plan.collection);
          continue;
        }
        // Two old owners collapse onto one new key. The source record stays on its own key with
        // its owner rewritten, so nothing is lost and both remain visible in the Project scope.
        await store.write(plan.collection, plan.from, plan.value);
        bump(plan.collection);
        continue;
      }
      claimed.add(slot);
      if (plan.collection === "rsi-schedule" && plan.to !== plan.from) {
        const value = { ...plan.value };
        const sourceKeys = value.__sourceKeys as string[] | undefined;
        delete value.__sourceKeys;
        await store.write(plan.collection, plan.to, value);
        for (const source of sourceKeys ?? [plan.from]) await store.delete(plan.collection, source);
        bump(plan.collection);
        continue;
      }
      if (plan.to !== plan.from) {
        const existing = await store.read(plan.collection, plan.to);
        if (existing) {
          if (plan.collection === "nightly-locks") {
            await store.write(plan.collection, plan.to, mergeNightlyLock(existing as OwnedRecord, plan.value, plan.to));
            await store.delete(plan.collection, plan.from);
            bump(plan.collection);
            continue;
          }
          await store.write(plan.collection, plan.from, plan.value);
          bump(plan.collection);
          continue;
        }
        await store.write(plan.collection, plan.to, plan.value);
        await store.delete(plan.collection, plan.from);
        bump(plan.collection);
        continue;
      }
      await store.write(plan.collection, plan.from, plan.value);
      bump(plan.collection);
    }
  }
  if (globalStore && globalMemoryPlans.length > 0) {
    for (const plan of globalMemoryPlans) {
      await globalStore.write("memories", plan.id, plan.value);
      bump("global-memories");
    }
  }

  // The Project configuration is built from the Workspace-era configurations. Two Workspaces of
  // the same Project that disagree about policy are a conflict: both originals are kept, the
  // conflict is recorded, and the scope is paused so no new execution starts on it.
  const scopeConfigs = new Map<string, WorkspaceConfig[]>();
  for (const config of persisted) {
    const scope = mapped[config.workspaceId];
    if (!scope) continue;
    scopeConfigs.set(scope, [...(scopeConfigs.get(scope) ?? []), config]);
  }
  const conflictReasons = new Map<string, string>();
  for (const [scope, configs] of scopeConfigs) {
    if (configs.length < 2) continue;
    const differing = configs
      .slice(1)
      .map((config) => configConflict(configs[0], config))
      .filter((field): field is string => field !== null);
    if (differing.length === 0) continue;
    conflictReasons.set(
      scope,
      `Conflicting configurations for this project: ${[...new Set(differing)].join(", ")}. The original settings were kept; save Project settings with automation unpaused to resolve this conflict.`,
    );
  }

  if (scopeConfigs.size > 0) {
    // The candidate configurations are built first and compared against what is already stored, so
    // a run that changes nothing takes no backup and rewrites nothing. `lastSeenAt` is excluded
    // from the comparison: the registry touches it on every selection, and a bare touch is not a
    // migration change.
    const candidates: Array<{ scope: string; config: ProjectConfig }> = [];
    const configsByScope = new Map<string, ProjectConfig | null>();
    for (const [scope, configs] of scopeConfigs) {
      const newest = [...configs].sort((a, b) => Date.parse(b.boundAt) - Date.parse(a.boundAt))[0];
      const projectId = parseProjectScope(scope);
      if (!projectId) continue;
      const existing = await store.read<ProjectConfig>(PROJECT_CONFIG_COLLECTION, workspaceStateKey(scope));
      configsByScope.set(scope, existing);
      if (existing) {
        const conflictReason = conflictReasons.get(scope);
        candidates.push({
          scope,
          config: conflictReason && !existing.conflictReason
            ? { ...existing, paused: true, conflictReason }
            : existing,
        });
        continue;
      }
      const hostProject = projectById.get(projectId);
      if (!hostProject?.projectRootPath) continue;
      const conflictReason = conflictReasons.get(scope) ?? null;
      const config: ProjectConfig = {
        schemaVersion: 3,
        scope,
        projectId,
        repoPath: hostProject.projectRootPath,
        kind: hostProject.projectKind,
        baseBranch: input.defaultBranch || "main",
        bindingVersion: newest.bindingVersion,
        boundAt: newest.boundAt,
        lastSeenAt: newest.lastSeenAt,
        provider: newest.provider,
        verificationProfile: newest.verificationProfile,
        automationMode: newest.automationMode,
        nightlyTime: newest.nightlyTime,
        timezone: newest.timezone,
        vetoWindowMinutes: newest.vetoWindowMinutes,
        mergeMethod: newest.mergeMethod,
        rsiCooldownMinutes: newest.rsiCooldownMinutes,
        rsiPolicy: newest.rsiPolicy,
        // A conflict always pauses the scope; otherwise the prior config's pause survives and is
        // never silently overwritten by the migration.
        paused: conflictReason ? true : newest.paused,
        conflictReason,
      };
      candidates.push({ scope, config });
    }
    const changedCandidates = candidates.filter(({ scope, config }) => {
      const existing = configsByScope.get(scope);
      if (!existing) return true;
      const { lastSeenAt: _existingSeen, ...existingRest } = existing;
      const { lastSeenAt: _candidateSeen, ...candidateRest } = config;
      return stableStringify(existingRest) !== stableStringify(candidateRest);
    });
    if (changedCandidates.length > 0) {
      if (!tookBackup) {
        backupDir = await backupStateDir(input.root, startedAt);
        tookBackup = true;
      }
      for (const { scope, config } of changedCandidates) {
        await store.write(PROJECT_CONFIG_COLLECTION, workspaceStateKey(scope), config);
        bump(PROJECT_CONFIG_COLLECTION);
      }
    }
  }

  const finishedAt = clock();
  const report: ProjectScopeMigrationReport = {
    schemaVersion: 1,
    revision: migrationRevision({ mapped, orphans, conflicts }),
    startedAt,
    finishedAt,
    mapped,
    orphans,
    conflicts,
    changed,
    backupDir,
  };
  await store.write(JOURNAL_COLLECTION, JOURNAL_ID, report);
  await store.delete(JOURNAL_COLLECTION, `${JOURNAL_ID}-pending`);
  if (globalBackupDir) {
    await store.write(JOURNAL_COLLECTION, `${JOURNAL_ID}-global-backup`, { root: globalStore?.root, backupDir: globalBackupDir, finishedAt });
  }
  return report;
}

/**
 * Fails a value that is not a Project scope. A caller that needs a bound scope uses the registry
 * instead; this helper exists for RPC inputs that must be a scope at all.
 */
export function requireProjectScope(scope: string): string {
  if (!parseProjectScope(scope)) throw new DomainError("INVALID_INPUT", "Select a project before using project-scoped data");
  return scope;
}
