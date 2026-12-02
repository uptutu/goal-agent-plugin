import type { PluginServerContext } from "@getpaseo/plugin/server";

import type { LegacyRecordSummary, MigrationStatus } from "../../shared/migration-rpc";
import { mapLegacyProjectRpc, migrationStatusRpc } from "../../shared/migration-rpc";
import type { StateStore } from "../state/store";
import { mapLegacyProject, readMigrationJournal, type WorkspaceMigrationReport, type WorkspaceRegistryLike } from "../state/workspace-migration";

export type MigrationApiServices = {
  store: StateStore;
  /** Proves the mapping target is already bound (and therefore Paseo-resolved, non-background). */
  registry: WorkspaceRegistryLike;
};

/** Empty mapping state for an install where the migration has never run. */
const EMPTY_STATUS: MigrationStatus = { revision: "", mapped: {}, unmapped: [], changedGoals: 0, unowned: [] };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Read-only summaries for legacy proposals/approvals that have no explicit Workspace owner. They
 * are never auto-assigned: unlike Goals and RSI records, the migration has no ownership root for
 * them. Listing them here is the only runtime surface that keeps them visible.
 */
async function unownedLegacyRecords(store: StateStore): Promise<LegacyRecordSummary[]> {
  const summaries: LegacyRecordSummary[] = [];
  for (const [collection, kind] of [["proposals", "proposal"], ["approvals", "approval"]] as const) {
    for (const record of await store.list<Record<string, unknown>>(collection)) {
      if (text(record.workspaceId)) continue;
      const id = text(record.id);
      if (!id) continue;
      const proposal = record.proposal && typeof record.proposal === "object" ? record.proposal as Record<string, unknown> : {};
      summaries.push({ id, title: text(record.title) ?? text(proposal.title) ?? id, status: text(record.status) ?? "unknown", kind });
    }
  }
  return summaries.sort((a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind));
}

/** Projects a journal and the ownerless-record summaries onto the RPC output. */
function statusOf(journal: WorkspaceMigrationReport, unowned: LegacyRecordSummary[]): MigrationStatus {
  return { revision: journal.revision, mapped: journal.mapped, unmapped: journal.unmapped, changedGoals: journal.changedGoals, unowned };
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
export function registerMigrationApi(server: PluginServerContext, services: () => Promise<MigrationApiServices>) {
  server.handle(migrationStatusRpc, async () => migrationStatus(await services()));
  server.handle(mapLegacyProjectRpc, async (input) => mapLegacyProjectHandler(await services(), input));
}
