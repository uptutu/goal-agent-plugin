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
    // Corruption must fail loudly even though the scoped read would have filtered this run out:
    // silently reporting an empty history for a Workspace whose state is unreadable is worse than
    // an error, because it looks like "nothing happened here".
    expect(() => readSnapshot({ stateDir: root, workspaceId: "wks_a" })).toThrow(/corrupt/i);
  });
});
