import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import { ProjectConfigSchema } from "../shared/project";
import type { GoalRecord } from "../shared/model";
import { workspaceStateKey } from "./workspaces/key";
import { StateStore } from "./state/store";
import { registerDeliveryApi } from "./delivery-api";

const scope = "project:v1:proj_1";
const otherScope = "project:v1:proj_2";
const at = "2026-12-03T00:00:00.000Z";

type Handler = (input: never, context: unknown) => Promise<unknown>;

function harness() {
  const handled = new Map<string, Handler>();
  const server = {
    handle: (rpc: { name: string }, handler: Handler) => { handled.set(rpc.name, handler); },
  } as unknown as PluginServerContext;
  return { handled, server };
}

function goalFixture(overrides: Record<string, unknown> = {}): GoalRecord {
  return {
    schemaVersion: 2,
    id: "goal_1",
    workspaceId: scope,
    status: "pr-open",
    rawInput: "Ship the export",
    revision: 1,
    acceptance: [],
    boundaries: { allowPaths: [], forbidPaths: [] },
    riskLevel: "low",
    createdBy: "paseo-client",
    createdAt: at,
    ...overrides,
  } as unknown as GoalRecord;
}

let store: StateStore;

beforeEach(async () => {
  store = new StateStore(await mkdtemp(join(tmpdir(), "goal-delivery-api-")));
});

describe("the delivery dossier RPC", () => {
  it("is registered under its own name and answers for an owned goal", async () => {
    await store.write("goals", "goal_1", goalFixture());
    const { handled, server } = harness();
    registerDeliveryApi(server, { store });
    const handler = handled.get("goal-agent.goal.delivery");
    expect(handler).toBeDefined();
    const report = await handler!({ workspaceId: scope, goalId: "goal_1" } as never, {});
    expect(report).toMatchObject({ goalId: "goal_1", scope, goalStatus: "pr-open" });
    expect((report as { run: unknown }).run).toBeNull();
  });

  it("does not reach a goal of another project", async () => {
    await store.write("goals", "goal_1", goalFixture({ workspaceId: otherScope }));
    const { handled, server } = harness();
    registerDeliveryApi(server, { store });
    const handler = handled.get("goal-agent.goal.delivery")!;
    await expect(handler({ workspaceId: scope, goalId: "goal_1" } as never, {})).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("resolves the services lazily for every request", async () => {
    await store.write("goals", "goal_1", goalFixture());
    const { handled, server } = harness();
    const resolve = vi.fn(async () => ({ store }));
    registerDeliveryApi(server, resolve);
    const handler = handled.get("goal-agent.goal.delivery")!;
    await handler({ workspaceId: scope, goalId: "goal_1" } as never, {});
    await handler({ workspaceId: scope, goalId: "goal_1" } as never, {});
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("answers while the project is paused", async () => {
    await store.write("goals", "goal_1", goalFixture());
    await store.write("project-configs", workspaceStateKey(scope), ProjectConfigSchema.parse({
      schemaVersion: 3,
      scope,
      projectId: "proj_1",
      repoPath: "/repo",
      baseBranch: "main",
      boundAt: at,
      lastSeenAt: at,
      paused: true,
    }));
    const { handled, server } = harness();
    registerDeliveryApi(server, { store });
    const handler = handled.get("goal-agent.goal.delivery")!;
    const report = await handler({ workspaceId: scope, goalId: "goal_1" } as never, {});
    expect(report).toMatchObject({ goalId: "goal_1", scope });
  });
});
