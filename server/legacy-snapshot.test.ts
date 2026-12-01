import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSnapshot } from "./snapshot";

describe("legacy snapshot corruption", () => {
  it("fails loudly for malformed legacy run evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "legacy-corrupt-"));
    await mkdir(join(root, "goal-runs", "run_1"), { recursive: true });
    await writeFile(join(root, "goal-runs", "run_1", "evidence.json"), "{broken");
    expect(() => readSnapshot({ stateDir: root })).toThrow(/corrupt/i);
  });
});
