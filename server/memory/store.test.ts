import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StateStore } from "../state/store";
import { MemoryStore } from "./store";

describe("MemoryStore", () => {
  it("preserves corrupt global memory and fails loudly", async () => {
    const root = await mkdtemp(join(tmpdir(), "global-memory-"));
    await mkdir(join(root, "memories"));
    await writeFile(join(root, "memories", "bad.json"), "{broken");
    const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
    await expect(store.listGlobal()).rejects.toMatchObject({ code: "STATE_CORRUPT" });
    expect(await readFile(join(root, "memories", "bad.json"), "utf8")).toBe("{broken");
  });

  it("uses default-deny RSI policy settings", async () => {
    const { RsiPolicySchema } = await import("../../shared/rsi-model");
    expect(RsiPolicySchema.parse({})).toMatchObject({ enabled: false, maxAutoImplementationsPerCycle: 1, maxRisk: "low" });
  });
});
