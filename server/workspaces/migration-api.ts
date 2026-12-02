import type { PluginServerContext } from "@getpaseo/plugin/server";

import type { LegacyRecordSummary, MigrationStatus } from "../../shared/migration-rpc";
import { mapLegacyProjectRpc, migrationStatusRpc } from "../../shared/migration-rpc";
import type { StateStore } from "../state/store";
import { mapLegacyProject, readMigrationJournal, workspaceOwners, type WorkspaceMigrationReport, type WorkspaceRegistryLike } from "../state/workspace-migration";
import { registerOnce } from "../register-once";

export type MigrationApiServices = {
  store: StateStore;
  /** Proves the mapping target is already bound (and therefore Paseo-resolved, non-background). */
  registry: WorkspaceRegistryLike;
};

/** Empty mapping state for an install where the migration has never run. */
const EMPTY_STATUS: MigrationStatus = { revision: "", mapped: {}, owners: {}, unmapped: [], changedGoals: 0, unowned: [] };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Read-only summaries for Legacy records that have no explicit Workspace owner. They are never
 * auto-assigned: proposals/approvals have no ownership root, and ownerless Goals/RSI/memory stay
 * visible without guessing a Workspace from a colliding legacy project ID.
 */
async function unownedLegacyRecords(store: StateStore): Promise<LegacyRecordSummary[]> {
  const summaries: LegacyRecordSummary[] = [];
  const add = (collection: string, record: Record<string, unknown>, kind: LegacyRecordSummary["kind"], title: string) => {
    if (text(record.workspaceId)) return;
    const id = text(record.id);
    if (!id) return;
    summaries.push({ id, title, status: text(record.status) ?? "unknown", kind, collection });
  };
  for (const [collection, kind] of [["proposals", "proposal"], ["approvals", "approval"]] as const) {
    for (const record of await store.list<Record<string, unknown>>(collection)) {
      const proposal = record.proposal && typeof record.proposal === "object" ? record.proposal as Record<string, unknown> : {};
      add(collection, record, kind, text(record.title) ?? text(proposal.title) ?? text(record.id) ?? "Legacy record");
    }
  }
  for (const record of await store.list<Record<string, unknown>>("goals")) {
    const spec = record.spec && typeof record.spec === "object" ? record.spec as Record<string, unknown> : {};
    add("goals", record, "goal", text(spec.title) ?? text(record.rawInput) ?? text(record.id) ?? "Legacy goal");
  }
  for (const collection of ["rsi-reports", "opportunities", "skill-proposals", "policy-suggestions", "maintenance-runs"]) {
    for (const record of await store.list<Record<string, unknown>>(collection)) {
      add(collection, record, "rsi", text(record.title) ?? text(record.expectedImpact) ?? text(record.summary) ?? text(record.id) ?? "Legacy RSI record");
    }
  }
  for (const record of await store.list<Record<string, unknown>>("memories")) {
    if (record.scope === "global") continue;
    add("memories", record, "memory", text(record.rule) ?? text(record.id) ?? "Legacy memory");
  }
  return summaries.sort((a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind) || (a.collection ?? "").localeCompare(b.collection ?? ""));
}

/** Projects a journal and the ownerless-record summaries onto the RPC output. */
function statusOf(journal: WorkspaceMigrationReport, unowned: LegacyRecordSummary[]): MigrationStatus {
  return {
    revision: journal.revision,
    mapped: journal.mapped,
    owners: Object.fromEntries(workspaceOwners(journal)),
    unmapped: journal.unmapped,
    changedGoals: journal.changedGoals,
    unowned,
  };
}

export async function migrationStatus(services: MigrationApiServices): Promise<MigrationStatus> {
  const journal = await readMigrationJournal(services.store);
  const unowned = await unownedLegacyRecords(services.store);
  return journal ? statusOf(journal, unowned) : { ...EMPTY_STATUS, unowned };
}

/**
 * Applies one operator mapping. Every authorization check — current revision, bound Workspace,
 * still-unmapped legacy project — lives in `mapLegacyProject`, so the same rules hold whether the
 * call arrives through this RPC or from boot-time tooling.
 */
export async function mapLegacyProjectHandler(services: MigrationApiServices, input: { legacyProjectId: string; workspaceId: string; revision: string }): Promise<MigrationStatus> {
  const report = await mapLegacyProject({ store: services.store, registry: services.registry, ...input });
  return statusOf(report, await unownedLegacyRecords(services.store));
}

/**
 * Registers both migration handlers once. `services` is resolved lazily and asynchronously per
 * call, matching the Workspace and RSI APIs, so a settings/reload re-boot swaps in a fresh store
 * without re-registering handlers.
 */
export function registerMigrationApi(server: PluginServerContext, services: () => Promise<MigrationApiServices>, registered?: Set<string>) {
  registerOnce(registered, migrationStatusRpc.name, () => server.handle(migrationStatusRpc, async () => migrationStatus(await services())));
  registerOnce(registered, mapLegacyProjectRpc.name, () => server.handle(mapLegacyProjectRpc, async (input) => mapLegacyProjectHandler(await services(), input)));
}
