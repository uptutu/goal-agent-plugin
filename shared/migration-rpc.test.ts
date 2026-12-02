import { describe, expect, it } from "vitest";
import { mapLegacyProjectRpc, migrationStatusRpc } from "./migration-rpc";

describe("Workspace migration RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [migrationStatusRpc, mapLegacyProjectRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("takes no input for the status read", () => {
    expect(migrationStatusRpc.input.safeParse({}).success).toBe(true);
  });

  it("requires the legacy project, the Project scope, and the journal revision to map", () => {
    expect(mapLegacyProjectRpc.input.safeParse({ legacyProjectId: "project_1", scope: "project:v1:proj_1", revision: "rev" }).success).toBe(true);
    for (const partial of [
      { scope: "project:v1:proj_1", revision: "rev" },
      { legacyProjectId: "project_1", revision: "rev" },
      { legacyProjectId: "project_1", scope: "project:v1:proj_1" },
    ]) {
      expect(mapLegacyProjectRpc.input.safeParse(partial).success, JSON.stringify(partial)).toBe(false);
    }
  });

  it("rejects empty identifiers so a blank picker selection can never map", () => {
    expect(mapLegacyProjectRpc.input.safeParse({ legacyProjectId: "", scope: "project:v1:proj_1", revision: "rev" }).success).toBe(false);
    expect(mapLegacyProjectRpc.input.safeParse({ legacyProjectId: "project_1", scope: "", revision: "rev" }).success).toBe(false);
    expect(mapLegacyProjectRpc.input.safeParse({ legacyProjectId: "project_1", scope: "project:v1:proj_1", revision: "" }).success).toBe(false);
  });

  it("rejects a real Workspace ID where a Project scope is required", () => {
    expect(mapLegacyProjectRpc.input.safeParse({ legacyProjectId: "project_1", scope: "wks_a", revision: "rev" }).success).toBe(false);
  });

  it("returns the same status shape from both RPCs", () => {
    const value = { revision: "rev", mapped: { project_1: "project:v1:proj_1" }, unmapped: ["project_2"], changedGoals: 3 };
    for (const rpc of [migrationStatusRpc, mapLegacyProjectRpc]) {
      const parsed = rpc.output.safeParse(value);
      expect(parsed.success, rpc.name).toBe(true);
    }
  });

  it("exposes manual-only ghost owners for mapping-target availability", () => {
    const parsed = migrationStatusRpc.output.safeParse({
      revision: "rev", mapped: {}, unmapped: ["project_2"], owners: { "project:v1:proj_ghost": "ghost" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.owners).toEqual({ "project:v1:proj_ghost": "ghost" });
  });

  it("carries read-only summaries for unowned legacy proposals and approvals", () => {
    const parsed = migrationStatusRpc.output.safeParse({
      revision: "rev", unmapped: [],
      unowned: [
        { id: "p1", title: "Legacy proposal", status: "pending-approval", kind: "proposal" },
        { id: "a1", title: "Legacy approval", status: "pending", kind: "approval" },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.unowned).toHaveLength(2);
  });

  it("defaults an empty status so a pre-migration install still renders", () => {
    const parsed = migrationStatusRpc.output.safeParse({ revision: "" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toMatchObject({ mapped: {}, unmapped: [], changedGoals: 0 });
  });
});
