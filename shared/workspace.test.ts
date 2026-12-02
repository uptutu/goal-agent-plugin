import { describe, expect, it } from "vitest";
import {
  WorkspaceConfigSchema,
  WorkspaceDefaultsSchema,
  WorkspaceIdSchema,
  WorkspaceSettingsSchema,
  WorkspaceSummarySchema,
} from "./workspace";
import { GoalRowSchema } from "./snapshot";

describe("Workspace schemas", () => {
  it("accepts opaque workspace ids as exact non-empty strings", () => {
    expect(WorkspaceIdSchema.parse("wks/opaque:value")).toBe("wks/opaque:value");
    expect(() => WorkspaceIdSchema.parse("")).toThrow();
  });

  it("parses a version-2 config with identity, binding, and policy fields", () => {
    const config = WorkspaceConfigSchema.parse({
      schemaVersion: 2,
      workspaceId: "wks/opaque:value",
      paseoProjectId: "proj_1",
      repoPath: "/repo",
      baseBranch: "main",
      boundAt: "2026-12-01T00:00:00.000Z",
      lastSeenAt: "2026-12-01T00:00:00.000Z",
    });
    expect(config).toMatchObject({
      schemaVersion: 2,
      workspaceId: "wks/opaque:value",
      repoPath: "/repo",
      bindingVersion: 1,
      paused: false,
      automationMode: "auto-low-risk",
    });
    expect(config.rsiPolicy.enabled).toBe(false);
  });

  it("fills host defaults for a newly bound workspace", () => {
    expect(WorkspaceDefaultsSchema.parse({})).toMatchObject({
      provider: "codex/gpt-5.4",
      verificationProfile: "default",
      automationMode: "auto-low-risk",
      nightlyTime: "03:00",
      timezone: "UTC",
      vetoWindowMinutes: 60,
      mergeMethod: "squash",
      rsiCooldownMinutes: 60,
    });
  });

  it("keeps editable settings free of identity and binding fields", () => {
    const settings = WorkspaceSettingsSchema.parse({ workspaceId: "wks_a", repoPath: "/repo", paused: true });
    expect(settings.paused).toBe(true);
    for (const key of ["schemaVersion", "workspaceId", "paseoProjectId", "repoPath", "baseBranch", "bindingVersion", "boundAt", "lastSeenAt"]) {
      expect(settings).not.toHaveProperty(key);
    }
  });

  it("summarizes availability without inventing a reason", () => {
    const summary = WorkspaceSummarySchema.parse({
      workspaceId: "wks_a",
      title: "Goal Agent",
      paseoProjectId: "proj_1",
      projectDisplayName: "goal-agent-plugin",
      directory: "/repo",
      branch: "main",
      status: "archived",
      configured: true,
      paused: false,
      available: false,
    });
    expect(summary.unavailableReason).toBeNull();
  });

  it("snapshot rows tighten workspaceId to the Workspace schema", () => {
    const row = {
      id: "goal_1", owner: null, status: "clarifying", title: "Ship", source: null,
      acceptance: [], allowPaths: [], forbidPaths: [], mergedSha: null, createdAt: null,
    };
    expect(GoalRowSchema.safeParse({ ...row, workspaceId: "" }).success).toBe(false);
    expect(GoalRowSchema.safeParse({ ...row, workspaceId: "wks_a" }).success).toBe(true);
    expect(GoalRowSchema.safeParse(row).success).toBe(true);
  });
});
