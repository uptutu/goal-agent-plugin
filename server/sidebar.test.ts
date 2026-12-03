import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StateStore } from "./state/store";
import { readSidebarCount } from "./sidebar";

describe("readSidebarCount", () => {
  it("aggregates actionable goals, pending proposals, and approvals across the Host", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "sidebar-count-")));
    await store.write("goals", "g_a", { id: "g_a", workspaceId: "wks_a", status: "awaiting-confirmation" });
    await store.write("goals", "g_b", { id: "g_b", workspaceId: "wks_b", status: "blocked" });
    await store.write("goals", "g_legacy", { id: "g_legacy", projectId: "wks_a", status: "pending-approval" });
    await store.write("goals", "g_running", { id: "g_running", workspaceId: "wks_a", status: "running" });
    await store.write("goals", "g_failed", { id: "g_failed", workspaceId: "wks_a", status: "failed" });
    await store.write("goals", "g_archived", { id: "g_archived", workspaceId: "wks_a", status: "blocked", archivedAt: "2026-12-03T00:00:00.000Z" });
    await store.write("goals", "g_trashed", { id: "g_trashed", workspaceId: "wks_a", status: "canceled", deletedAt: "2026-12-03T00:00:00.000Z" });
    await store.write("proposals", "p_pending", { id: "p_pending", status: "pending-approval" });
    await store.write("proposals", "p_done", { id: "p_done", status: "approved" });
    await store.write("approvals", "a_1", { id: "a_1" });
    await store.write("approvals", "a_2", { id: "a_2" });
    expect(await readSidebarCount(store)).toEqual({ goals: 3, current: 5, history: 1, trash: 1, proposals: 1, approvals: 2 });
  });

  it("returns zeroes for an empty Host", async () => {
    const store = new StateStore(await mkdtemp(join(tmpdir(), "sidebar-count-")));
    expect(await readSidebarCount(store)).toEqual({ goals: 0, current: 0, history: 0, trash: 0, proposals: 0, approvals: 0 });
  });
});
