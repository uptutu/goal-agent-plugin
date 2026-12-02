import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { withStateMigrationLock } from "./migration-lock";
import { StateStore } from "./store";
import { fileURLToPath } from "node:url";

describe("state migration lock", () => {
  it("serializes callers holding independent store instances", async () => {
    const root = await mkdtemp(join(tmpdir(), "migration-lock-"));
    const stores = [new StateStore(root), new StateStore(root)];
    let active = 0;
    let maximum = 0;
    const run = (store: StateStore) => withStateMigrationLock(store.root, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
    });

    await Promise.all(stores.map(run));

    expect(maximum).toBe(1);
    await rm(root, { recursive: true, force: true });
  });

  it("serializes separate Node processes through the filesystem lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "migration-process-lock-"));
    const moduleSource = await readFile(fileURLToPath(new URL("./migration-lock.ts", import.meta.url)), "utf8");
    const compiled = ts.transpileModule(moduleSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const modulePath = join(root, "migration-lock.cjs");
    const runnerPath = join(root, "runner.cjs");
    const logPath = join(root, "events.log");
    await writeFile(modulePath, compiled);
    await writeFile(runnerPath, [
      "const { appendFile } = require('node:fs/promises');",
      "const { withStateMigrationLock } = require('./migration-lock.cjs');",
      "const [root, log, label] = process.argv.slice(2);",
      "withStateMigrationLock(root, async () => {",
      "  await appendFile(log, `${label}:start\\n`);",
      "  await new Promise((resolve) => setTimeout(resolve, 80));",
      "  await appendFile(log, `${label}:end\\n`);",
      "}).catch((error) => { console.error(error); process.exitCode = 1; });",
    ].join("\n"));
    const run = (label: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [runnerPath, root, logPath, label]);
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Lock worker exited ${code}`)));
    });

    await Promise.all([run("one"), run("two")]);

    const activeOrder: string[] = [];
    for (const line of (await readFile(logPath, "utf8")).trim().split("\n")) {
      if (line.endsWith(":start")) activeOrder.push(line.slice(0, -6));
      else {
        expect(activeOrder.shift()).toBe(line.slice(0, -4));
      }
    }
    expect(activeOrder).toEqual([]);
    await rm(root, { recursive: true, force: true });
  });
});
