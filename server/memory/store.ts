import { randomUUID } from "node:crypto";
import { MemoryRecordSchema, type MemoryRecord } from "../../shared/rsi-model";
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

  async listProject(projectId: string): Promise<MemoryRecord[]> {
    return (await this.options.projectStore.list<MemoryRecord>("memories"))
      .map((record) => MemoryRecordSchema.parse(record))
      .filter((record) => record.projectId === projectId && record.status !== "deleted");
  }

  async listAllProject(): Promise<MemoryRecord[]> {
    return (await this.options.projectStore.list<MemoryRecord>("memories"))
      .map((record) => MemoryRecordSchema.parse(record))
      .filter((record) => record.scope !== "global" && record.status !== "deleted");
  }

  async listGlobal(): Promise<MemoryRecord[]> {
    if (!this.options.globalStore) return [];
    return (await this.options.globalStore.list<MemoryRecord>("memories"))
      .map((record) => MemoryRecordSchema.parse(record))
      .filter((record) => record.scope === "global" && record.status !== "deleted");
  }

  async read(id: string): Promise<MemoryRecord | null> {
    for (const store of [this.options.projectStore, this.options.globalStore]) {
      if (!store) continue;
      const record = await store.read<MemoryRecord>("memories", id);
      if (record) return MemoryRecordSchema.parse(record);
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
    if (record.scope === "global" && this.options.globalStore !== this.options.projectStore) {
      await this.options.projectStore.delete("memories", record.id);
    }
  }

  async purgeDeep(id: string): Promise<MemoryRecord | null> {
    const record = await this.read(id);
    if (!record) return null;
    const project = await this.options.projectStore.list<MemoryRecord>("memories");
    const global = this.options.globalStore ? await this.options.globalStore.list<MemoryRecord>("memories") : [];
    const linked = [...project, ...global].filter((item) => item.id === id || item.sourceMemoryIds.includes(id));
    for (const item of linked) {
      await this.options.projectStore.delete("memories", item.id);
      await this.options.globalStore?.delete("memories", item.id);
    }
    return record;
  }

  async projectEvents(projectId: string): Promise<StoredEvent[]> {
    return (await this.options.projectStore.list<StoredEvent>("events"))
      .filter((event) => event.details.projectId === projectId)
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  async auditPurge(record: MemoryRecord, reason: string): Promise<void> {
    await this.options.projectStore.appendEvent({
      schemaVersion: 1, id: randomUUID(), at: new Date().toISOString(), actor: "paseo-client",
      action: "memory.purge", result: "purged", details: { projectId: record.projectId, memoryId: record.id },
    });
  }
}
