import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { DomainError } from "../errors";
import type { StoredEvent } from "../../shared/model";

export function resolveStateDir(override?: string): string {
  return override?.trim() || process.env.GOAL_AGENT_STATE_DIR?.trim() || "";
}

export class StateStore {
  readonly root: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    if (!root) throw new DomainError("STATE_DIR_REQUIRED", "Configure a goal-agent state directory");
    this.root = resolve(root);
  }

  private path(collection: string, id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(collection) || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      throw new DomainError("INVALID_STATE_KEY", "Collection and id must be safe path segments");
    }
    return join(this.root, collection, `${id}.json`);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async read<T>(collection: string, id: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(this.path(collection, id), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof SyntaxError) {
        throw new DomainError("STATE_CORRUPT", `Corrupt state record: ${collection}/${id}`);
      }
      throw error;
    }
  }

  write<T>(collection: string, id: string, value: T): Promise<void> {
    return this.serial(() => this.writeNow(collection, id, value));
  }

  private async writeNow<T>(collection: string, id: string, value: T): Promise<void> {
      const path = this.path(collection, id);
      await mkdir(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temp, "wx");
        try {
          await handle.writeFile(JSON.stringify(value, null, 2));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
  }

  delete(collection: string, id: string): Promise<void> {
    return this.serial(() => rm(this.path(collection, id), { force: true }));
  }

  async compareAndSwap<T>(collection: string, id: string, matches: (current: T | null) => boolean, value: T): Promise<boolean> {
    return this.serial(async () => {
      const current = await this.read<T>(collection, id);
      if (!matches(current)) return false;
      await this.writeNow(collection, id, value);
      return true;
    });
  }

  async list<T>(collection: string): Promise<T[]> {
    let names: string[];
    try {
      names = (await readdir(join(this.root, collection))).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: T[] = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      const value = await this.read<T>(collection, id);
      if (value) records.push(value);
    }
    return records;
  }

  appendEvent(event: StoredEvent): Promise<void> {
    return this.write("events", event.id, event);
  }
}
