import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm, stat } from "node:fs/promises";

const processTails = new Map<string, Promise<void>>();
const LOCK_WAIT_MS = 30_000;
const STALE_LOCK_MS = 60_000;

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function reclaimStaleLock(path: string): Promise<boolean> {
  let reapHandle;
  const reapPath = `${path}.reap`;
  try {
    reapHandle = await open(reapPath, "wx");
    await reapHandle.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID() }));
    await reapHandle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const reapOwner = JSON.parse(await readFile(reapPath, "utf8")) as { pid?: number };
        if (Number.isInteger(reapOwner.pid) && !processIsAlive(reapOwner.pid!)) {
          const abandoned = `${reapPath}.stale-${randomUUID()}`;
          await rename(reapPath, abandoned);
          await rm(abandoned, { force: true });
        }
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code !== "ENOENT") {
          try {
            if (Date.now() - (await stat(reapPath)).mtimeMs > STALE_LOCK_MS) {
              const abandoned = `${reapPath}.stale-${randomUUID()}`;
              await rename(reapPath, abandoned);
              await rm(abandoned, { force: true });
            }
          } catch (statError) {
            if ((statError as NodeJS.ErrnoException).code !== "ENOENT") return false;
          }
        }
      }
      return false;
    }
    throw error;
  }
  try {
    const [details, raw] = await Promise.all([stat(path), readFile(path, "utf8")]);
    let owner: { pid?: number } = {};
    try {
      owner = JSON.parse(raw) as { pid?: number };
    } catch {
      // A process can die after creating the lock but before completing its metadata write.
    }
    const stale = Number.isInteger(owner.pid)
      ? !processIsAlive(owner.pid!)
      : Date.now() - details.mtimeMs > STALE_LOCK_MS;
    if (!stale) return false;
    const abandoned = `${path}.stale-${randomUUID()}`;
    await rename(path, abandoned);
    await rm(abandoned, { force: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  } finally {
    await reapHandle.close();
    await rm(reapPath, { force: true });
  }
}

async function withFileLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const path = `${root}.migration-lock`;
  const token = randomUUID();
  const started = Date.now();
  let handle;
  while (!handle) {
    let createdPath = false;
    try {
      handle = await open(path, "wx");
      createdPath = true;
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }));
      await handle.sync();
    } catch (error) {
      await handle?.close().catch(() => undefined);
      handle = undefined;
      if (createdPath) {
        await rm(path, { force: true });
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await reclaimStaleLock(path);
      if (Date.now() - started >= LOCK_WAIT_MS) throw new Error(`Timed out waiting for state migration lock: ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    return await work();
  } finally {
    await handle.close();
    try {
      const owner = JSON.parse(await readFile(path, "utf8")) as { token?: string };
      if (owner.token === token) await rm(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** Serializes same-process callers and excludes other processes for the full migration transaction. */
export async function withStateMigrationLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const previous = processTails.get(root) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(() => withFileLock(root, work));
  const tail = result.then(() => undefined, () => undefined);
  processTails.set(root, tail);
  try {
    return await result;
  } finally {
    if (processTails.get(root) === tail) processTails.delete(root);
  }
}
