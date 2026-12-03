import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import type { KnowledgeSearchResult } from "../shared/knowledge-rpc";
import type { MemoryRecord } from "../shared/rsi-model";
import { registerKnowledgeApi, type KnowledgeApiServices } from "./knowledge-api";
import { MemoryStore } from "./memory/store";
import { StateStore } from "./state/store";

const now = "2026-12-03T00:00:00.000Z";
const scope = "project:v1:proj_a";

function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    schemaVersion: 1, id: "m1", scope: "project", workspaceId: scope,
    rule: "Run the regression test before claiming done", reason: "Missing verification",
    confidence: 0.9, tags: ["testing"], status: "active", version: 1,
    seenDates: [now], projects: [scope], evidenceRefs: ["test:1"], fixRefs: [],
    sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "knowledge-api-"));
  const globalRoot = await mkdtemp(join(tmpdir(), "knowledge-api-global-"));
  const store = new StateStore(root);
  const memoryStore = new MemoryStore({ projectStore: store, globalStore: new StateStore(globalRoot) });
  return { store, memoryStore };
}

function harness(services: KnowledgeApiServices | ((context: unknown) => Promise<KnowledgeApiServices>)) {
  const handled = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const server = {
    handle: (rpc: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => {
      handled.set(rpc.name, handler);
    },
  } as unknown as PluginServerContext;
  registerKnowledgeApi(server, services as never);
  return handled;
}

describe("knowledge API registration", () => {
  it("contributes the search and decision RPCs", async () => {
    const { store, memoryStore } = await setup();
    const handled = harness({ store, memoryStore, globalMemoryMode: "read-only" });
    expect([...handled.keys()]).toEqual(expect.arrayContaining([
      "goal-agent.knowledge.search",
      "goal-agent.knowledge.memory.decision",
    ]));
  });

  it("searches through a lazy resolver", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    let resolved = 0;
    const handled = harness(async () => {
      resolved += 1;
      return { store, memoryStore, globalMemoryMode: "read-only" as const };
    });
    const search = handled.get("goal-agent.knowledge.search")!;
    const result = await search({ workspaceId: scope }, {}) as KnowledgeSearchResult;
    expect(resolved).toBe(1);
    expect(result.selected.map((item) => item.memoryId)).toEqual(["m1"]);
    expect(result.scope).toBe(scope);
  });

  it("returns a context that matches the selected records exactly", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await memoryStore.write(memory({ id: "m2", rule: "Second rule" }));
    const handled = harness({ store, memoryStore, globalMemoryMode: "read-only" });
    const search = handled.get("goal-agent.knowledge.search")!;
    const result = await search({ workspaceId: scope, maxTokens: 400 }, {}) as KnowledgeSearchResult;
    expect(result.selected.length).toBe(2);
    expect(result.usedTokens).toBeLessThanOrEqual(400);
    expect(result.context.length).toBeLessThanOrEqual(400 * 4);
    for (const item of result.selected) expect(result.context).toContain(`[${item.memoryId}|`);
  });

  it("keeps global memory out of the search when the Host disables it", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await memoryStore.write(memory({ id: "g1", scope: "global", workspaceId: undefined, projects: [scope, "project:v1:proj_b"] }));
    const handled = harness({ store, memoryStore, globalMemoryMode: "off" });
    const search = handled.get("goal-agent.knowledge.search")!;
    const result = await search({ workspaceId: scope }, {}) as KnowledgeSearchResult;
    expect(result.selected.map((item) => item.memoryId)).toEqual(["m1"]);
    expect(result.globalMemoryMode).toBe("off");
  });

  it("does not change any memory record while searching", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    const handled = harness({ store, memoryStore, globalMemoryMode: "read-only" });
    const search = handled.get("goal-agent.knowledge.search")!;
    await search({ workspaceId: scope }, {});
    const stored = await memoryStore.read("m1", "project");
    expect(stored?.usageCount).toBe(0);
    expect(stored?.version).toBe(1);
  });

  it("activates a memory through the decision RPC", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ status: "candidate" }));
    const handled = harness({ store, memoryStore, globalMemoryMode: "read-only", assertCanActivate: async () => undefined });
    const decide = handled.get("goal-agent.knowledge.memory.decision")!;
    const result = await decide({ workspaceId: scope, memoryId: "m1", expectedVersion: 1, decision: "activate", reason: "Reviewed" }, {});
    expect(result).toMatchObject({ memoryId: "m1", status: "active", fromVersion: 1, toVersion: 2 });
    expect((await memoryStore.read("m1", "project"))?.status).toBe("active");
  });

  it("refuses a decision on another Project's memory", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ workspaceId: "project:v1:proj_b", status: "candidate" }));
    const handled = harness({ store, memoryStore, globalMemoryMode: "read-only", assertCanActivate: async () => undefined });
    const decide = handled.get("goal-agent.knowledge.memory.decision")!;
    await expect(decide({ workspaceId: scope, memoryId: "m1", expectedVersion: 1, decision: "activate", reason: "Reviewed" }, {}))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a stale decision through the RPC", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ status: "candidate", version: 4 }));
    const handled = harness({ store, memoryStore, globalMemoryMode: "read-only", assertCanActivate: async () => undefined });
    const decide = handled.get("goal-agent.knowledge.memory.decision")!;
    await expect(decide({ workspaceId: scope, memoryId: "m1", expectedVersion: 1, decision: "activate", reason: "Reviewed" }, {}))
      .rejects.toMatchObject({ code: "GOAL_CHANGED" });
  });
});
