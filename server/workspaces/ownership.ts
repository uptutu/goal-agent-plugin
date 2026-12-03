import { DomainError } from "../errors";
import type { StateStore } from "../state/store";

/**
 * Loads a record and proves it belongs to `workspaceId` before any mutation runs. A missing record
 * and a record owned by another Workspace both fail as NOT_FOUND so existence never leaks across
 * Workspaces. Records without an owner (pre-migration legacy rows) are also NOT_FOUND: they stay
 * unreachable through Workspace-scoped RPCs until the migration backfills their `workspaceId`.
 */
export async function requireWorkspaceRecord<T extends { workspaceId?: string; archivedAt?: string; deletedAt?: string }>(
  store: StateStore,
  collection: string,
  id: string,
  workspaceId: string,
  options: { includeHidden?: boolean } = {},
): Promise<T> {
  const record = await store.read<T>(collection, id);
  if (!record || record.workspaceId !== workspaceId) {
    throw new DomainError("NOT_FOUND", `Record not found: ${collection}/${id}`);
  }
  if (collection === "goals" && !options.includeHidden && (record.archivedAt || record.deletedAt)) {
    throw new DomainError("NOT_FOUND", `Record not found: ${collection}/${id}`);
  }
  return record;
}
