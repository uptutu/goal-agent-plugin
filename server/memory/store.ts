import { randomUUID } from "node:crypto";
import { MemoryRecordSchema, memoryOwnerId, type MemoryRecord, type MemoryScope } from "../../shared/rsi-model";
import type { StoredEvent } from "../../shared/model";
import { DomainError } from "../errors";
import { StateStore } from "../state/store";

export class MemoryStore {
  constructor(private options: { projectStore: StateStore; globalStore?: StateStore }) {}

  hasGlobalStore(): boolean { return Boolean(this.options.globalStore); }

  private target(record: MemoryRecord): StateStore {
    if (record.scope === "global") {
      if (!this.options.globalStore) throw new DomainError("STATE_DIR_REQUIRED", "Global memory directory is not configured");
      return this.options.globalStore;
    }
    return this.options.projectStore;
  }

  /** Project memory owned by an explicit Workspace; unmapped legacy records stay ownerless. */
  async listProject(workspaceId: string): Promise<MemoryRecord[]> {
    return (await this.options.projectStore.list<MemoryRecord>("memories"))
      .map((record) => MemoryRecordSchema.parse(record))
      .filter((record) => memoryOwnerId(record) === workspaceId && record.status !== "deleted");
  }

  /** Runtime cross-Workspace maintenance input; ownerless legacy rows remain migration-only. */
  async listAllProject(): Promise<MemoryRecord[]> {
    return (await this.options.projectStore.list<MemoryRecord>("memories"))
      .map((record) => MemoryRecordSchema.parse(record))
      .filter((record) => record.scope !== "global" && memoryOwnerId(record) !== undefined && record.status !== "deleted");
  }

  async listGlobal(): Promise<MemoryRecord[]> {
    if (!this.options.globalStore) return [];
    return (await this.options.globalStore.list<MemoryRecord>("memories"))
      .map((record) => MemoryRecordSchema.parse(record))
      .filter((record) => record.scope === "global" && record.status !== "deleted");
  }

  async read(id: string, scope?: MemoryScope): Promise<MemoryRecord | null> {
    // Global memory is Host-level and wins when an ambiguous caller supplies only an ID. Purge
    // callers pass the displayed scope explicitly, so a project row can never delete a global row
    // that happens to share its filename.
    const stores = scope === "global"
      ? [this.options.globalStore]
      : scope
        ? [this.options.projectStore]
        : [this.options.globalStore, this.options.projectStore];
    for (const store of stores) {
      if (!store) continue;
      const record = await store.read<MemoryRecord>("memories", id);
      if (record && (!scope || record.scope === scope)) return MemoryRecordSchema.parse(record);
    }
    return null;
  }

  async write(record: MemoryRecord): Promise<MemoryRecord> {
    const parsed = MemoryRecordSchema.parse(record);
    await this.target(parsed).write("memories", parsed.id, parsed);
    return parsed;
  }

  async purge(record: MemoryRecord): Promise<void> {
    await this.target(record).delete("memories", record.id);
  }

  async purgeDeep(id: string, scope: MemoryScope, authorize: (record: MemoryRecord) => boolean): Promise<MemoryRecord | null> {
    const record = await this.read(id, scope);
    if (!record) return null;
    const project = await this.options.projectStore.list<MemoryRecord>("memories");
    const global = this.options.globalStore ? await this.options.globalStore.list<MemoryRecord>("memories") : [];
    const all = [...project, ...global];
    const linkedIds = new Set([id]);
    // Links are directional in the data: a promoted global names its project sources, while a
    // project copy may not name the global. Walk both directions so a Host-level global purge
    // removes the copies it was promoted from, without weakening per-copy authorization.
    for (;;) {
      const referencedByLinked = new Set(all.filter((item) => linkedIds.has(item.id)).flatMap((item) => item.sourceMemoryIds));
      const added = all.filter((item) => !linkedIds.has(item.id) && (
        item.sourceMemoryIds.some((source) => linkedIds.has(source)) || referencedByLinked.has(item.id)
      ));
      if (!added.length) break;
      for (const item of added) linkedIds.add(item.id);
    }
    const linked = all.filter((item) => linkedIds.has(item.id));
    for (const item of linked) {
      // Authorization is per copy, after the root's scope/owner proof. A Workspace project purge
      // cannot delete a promoted global copy; a Host-level global purge may remove linked copies.
      if (!authorize(item)) continue;
      if (item.scope === "global") await this.options.globalStore?.delete("memories", item.id);
      else await this.options.projectStore.delete("memories", item.id);
    }
    return record;
  }

  async projectEvents(workspaceId: string): Promise<StoredEvent[]> {
    return (await this.options.projectStore.list<StoredEvent>("events"))
      .filter((event) => event.details.workspaceId === workspaceId)
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  /**
   * Content-free purge audit. `workspaceId` is the purged memory's *own* owner, so a Host-level
   * global memory (which has none) deliberately records no owner rather than borrowing the
   * requesting Workspace's — `details.workspaceId` is read as the event's owner by the scoped
   * snapshot and `NightlyRunner`, so a borrowed value would file a Host-level purge into one
   * Workspace's history. `memoryScope` states which kind was purged.
   */
  async auditPurge(record: MemoryRecord, reason: string): Promise<void> {
    const owner = record.scope === "global" ? undefined : record.workspaceId;
    await this.options.projectStore.appendEvent({
      schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "paseo-client",
      action: "memory.purge", result: "purged",
      details: { ...(owner ? { workspaceId: owner } : {}), memoryScope: record.scope, memoryId: record.id },
    });
  }
}
