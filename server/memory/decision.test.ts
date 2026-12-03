import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { StoredEvent } from "../../shared/model";
import type { MemoryRecord } from "../../shared/rsi-model";
import { DomainError } from "../errors";
import { StateStore } from "../state/store";
import { decideMemory } from "./decision";
import { MemoryStore } from "./store";

const now = "2026-12-03T00:00:00.000Z";
const scope = "project:v1:proj_a";

function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    schemaVersion: 1, id: "m1", scope: "project", workspaceId: scope,
    rule: "Run the regression test before claiming done", reason: "Missing verification",
    confidence: 0.9, tags: ["testing"], status: "candidate", version: 1,
    seenDates: [now], projects: [scope], evidenceRefs: ["test:1"], fixRefs: [],
    sourceMemoryIds: [], usageCount: 0, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "memory-decision-"));
  const globalRoot = await mkdtemp(join(tmpdir(), "memory-decision-global-"));
  const store = new StateStore(root);
  const memoryStore = new MemoryStore({ projectStore: store, globalStore: new StateStore(globalRoot) });
  return { store, memoryStore };
}

const allow = async () => undefined;

describe("memory decision", () => {
  it("activates a reviewed candidate and bumps the version", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    const result = await decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed the evidence", assertCanActivate: allow, now: () => now,
    });
    expect(result).toMatchObject({ memoryId: "m1", decision: "activate", status: "active", fromVersion: 1, toVersion: 2 });
    const stored = await memoryStore.read("m1", "project");
    expect(stored?.status).toBe("active");
    expect(stored?.version).toBe(2);
  });

  it("refuses to activate a candidate without evidence references", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ evidenceRefs: [] }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await memoryStore.read("m1", "project"))?.status).toBe("candidate");
  });

  it("refuses to activate a candidate below the confidence floor", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ confidence: 0.59 }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("refuses to activate a memory owned by another Project", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ workspaceId: "project:v1:proj_b" }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses to act on an ownerless memory", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ workspaceId: undefined }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a same-id Host-level global memory without revealing that it exists", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ id: "g1", scope: "global", workspaceId: undefined, status: "active" }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "g1", expectedVersion: 1,
      decision: "deprecate", reason: "Cleanup",
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await memoryStore.read("g1", "global"))?.status).toBe("active");
  });

  it("refuses to change a memory that is not project memory", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ scope: "global-candidate" }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses to change a conflicted memory", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ status: "conflicted" }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("refuses a stale expectedVersion", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ version: 3 }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 2,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "GOAL_CHANGED" });
    expect((await memoryStore.read("m1", "project"))?.status).toBe("candidate");
  });

  it("refuses to activate when the Project is not active and available", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed",
      assertCanActivate: async () => { throw new DomainError("INVALID_INPUT", "Project is not active"); },
    })).rejects.toMatchObject({ code: "INVALID_INPUT", message: "Project is not active" });
    expect((await memoryStore.read("m1", "project"))?.status).toBe("candidate");
  });

  it("fails closed when the activation gate is absent", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed",
    })).rejects.toMatchObject({ code: "PERMISSION_REQUIRED" });
    expect((await memoryStore.read("m1", "project"))?.status).toBe("candidate");
  });

  it("keeps a concurrent provenance edit that arrives during the decision", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    const original = store.compareAndSwap.bind(store);
    vi.spyOn(store, "compareAndSwap").mockImplementation(async (collection, id, matches, value) => {
      await store.write("memories", id, { ...memory(), seenDates: [now, "2026-12-04T00:00:00.000Z"], version: 1 });
      return original(collection, id, matches, value);
    });
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "GOAL_CHANGED" });
    const stored = await memoryStore.read("m1", "project");
    expect(stored?.seenDates).toEqual([now, "2026-12-04T00:00:00.000Z"]);
    expect(stored?.status).toBe("candidate");
  });

  it("deprecates active memory as a recovery action without the activation gate", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ status: "active" }));
    const result = await decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "deprecate", reason: "The rule no longer holds", now: () => now,
    });
    expect(result).toMatchObject({ decision: "deprecate", status: "deprecated", fromVersion: 1, toVersion: 2 });
    expect((await memoryStore.read("m1", "project"))?.status).toBe("deprecated");
  });

  it("refuses to deprecate a memory that was never active", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory({ status: "candidate" }));
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "deprecate", reason: "Cleanup",
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("requires a decision reason", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await expect(decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "   ", assertCanActivate: allow,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("does not count a decision as memory usage", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed", assertCanActivate: allow,
    });
    const stored = await memoryStore.read("m1", "project");
    expect(stored?.usageCount).toBe(0);
    expect(stored?.lastUsedAt).toBeUndefined();
  });

  it("audits the decision without copying any memory content", async () => {
    const { store, memoryStore } = await setup();
    await memoryStore.write(memory());
    await decideMemory({
      store, workspaceId: scope, memoryId: "m1", expectedVersion: 1,
      decision: "activate", reason: "Reviewed the evidence", assertCanActivate: allow, now: () => now,
    });
    const events = await store.list<StoredEvent>("events");
    const audit = events.find((event) => event.action === "knowledge.memory.decision");
    expect(audit).toBeDefined();
    expect(audit?.actor).toBe("paseo-client");
    expect(audit?.details).toMatchObject({
      workspaceId: scope, memoryId: "m1", memoryScope: "project",
      decision: "activate", fromVersion: 1, toVersion: 2,
    });
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain("Run the regression test");
    expect(serialized).not.toContain("Missing verification");
    expect(serialized).not.toContain("test:1");
    expect(serialized).not.toContain("Reviewed the evidence");
  });
});
