import { describe, expect, it } from "vitest";
import { projectSettingsReadRpc, projectSettingsSaveRpc, settingsReadRpc, settingsSaveRpc } from "./settings-rpc";

describe("Project settings RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [projectSettingsReadRpc, projectSettingsSaveRpc, settingsReadRpc, settingsSaveRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("projectSettingsReadRpc requires a Project scope", () => {
    expect(projectSettingsReadRpc.input.safeParse({}).success).toBe(false);
    expect(projectSettingsReadRpc.input.safeParse({ workspaceId: "wks_a" }).success).toBe(false);
    expect(projectSettingsReadRpc.input.safeParse({ workspaceId: "project:v1:proj_1" }).success).toBe(true);
  });

  it("projectSettingsReadRpc output carries revision and Project settings values", () => {
    const parsed = projectSettingsReadRpc.output.safeParse({ revision: "r1", values: {} });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.values.paused).toBe(false);
    expect(parsed.success && parsed.data.values.rsiPolicy.enabled).toBe(false);
  });

  it("projectSettingsSaveRpc requires a Project scope, revision, and values", () => {
    expect(projectSettingsSaveRpc.input.safeParse({ revision: "r1", values: {} }).success).toBe(false);
    expect(projectSettingsSaveRpc.input.safeParse({ workspaceId: "project:v1:proj_1", values: {} }).success).toBe(false);
    expect(projectSettingsSaveRpc.input.safeParse({ workspaceId: "project:v1:proj_1", revision: "r1" }).success).toBe(false);
    expect(projectSettingsSaveRpc.input.safeParse({ workspaceId: "project:v1:proj_1", revision: "r1", values: {} }).success).toBe(true);
  });

  it("accepts a partial Project patch without materializing defaults", () => {
    const parsed = projectSettingsSaveRpc.input.safeParse({
      workspaceId: "project:v1:proj_1", revision: "r1", values: { paused: true, rsiPolicy: { enabled: true } },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.values).toEqual({ paused: true, rsiPolicy: { enabled: true } });
  });

  it("Project settings values reject client-supplied identity and binding fields", () => {
    for (const key of ["repoPath", "paseoProjectId", "baseBranch", "scope", "projectId", "workspaceId", "boundAt", "lastSeenAt", "bindingVersion", "schemaVersion"]) {
      expect(
        projectSettingsSaveRpc.input.safeParse({ workspaceId: "project:v1:proj_1", revision: "r1", values: { [key]: "x" } }).success,
        `${key} must never be client-writable`,
      ).toBe(false);
    }
  });

  it("Host runtime settings RPCs keep their permissive read shape", () => {
    expect(settingsReadRpc.input.safeParse({}).success).toBe(true);
    expect(settingsReadRpc.output.safeParse({ revision: "r1", values: { anything: 1 } }).success).toBe(true);
  });
});

describe("Host settings RPC contract", () => {
  const hostValues = { stateDir: "/state", defaultBranch: "main", workspaceDefaults: {} };

  it("requires workspaceDefaults and not the deprecated top-level policy", () => {
    expect(settingsSaveRpc.input.safeParse({ revision: "r1", values: hostValues }).success).toBe(true);
    // The deprecated top-level single-project policy is not required by the Host form.
    expect(settingsSaveRpc.input.safeParse({ revision: "r1", values: { stateDir: "/state", defaultBranch: "main" } }).success).toBe(false);
  });

  it("round-trips workspaceDefaults through the save input", () => {
    const parsed = settingsSaveRpc.input.safeParse({
      revision: "r1",
      values: { ...hostValues, workspaceDefaults: { provider: "codex/gpt-5.4", automationMode: "observe", vetoWindowMinutes: 15, mergeMethod: "rebase", rsiCooldownMinutes: 120, timezone: "Europe/Berlin", nightlyTime: "01:30" } },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.values.workspaceDefaults).toMatchObject({
      provider: "codex/gpt-5.4", automationMode: "observe", vetoWindowMinutes: 15,
      mergeMethod: "rebase", rsiCooldownMinutes: 120, timezone: "Europe/Berlin", nightlyTime: "01:30",
    });
    // Nested RSI policy survives the round-trip with its schema defaults applied.
    expect(parsed.success && parsed.data.values.workspaceDefaults.rsiPolicy.enabled).toBe(false);
  });

  it("rejects deprecated top-level policy fields written from the Host form", () => {
    for (const [key, value] of Object.entries({
      projectId: "project_1", repoPath: "/repo", provider: "codex/gpt-5.4", verificationProfile: "default",
      automationMode: "observe", nightlyTime: "03:00", timezone: "UTC", vetoWindowMinutes: 60,
      mergeMethod: "squash", rsiCooldownMinutes: 60, rsiPolicy: {},
    })) {
      expect(
        settingsSaveRpc.input.safeParse({ revision: "r1", values: { ...hostValues, [key]: value } }).success,
        `deprecated top-level ${key} must not be writable from the Host form`,
      ).toBe(false);
    }
  });

  it("removes the Host pause switch: pause is Project-scoped only", () => {
    expect(settingsSaveRpc.input.safeParse({ revision: "r1", values: { ...hostValues, paused: true } }).success).toBe(false);
    expect(projectSettingsSaveRpc.input.safeParse({ workspaceId: "project:v1:proj_1", revision: "r1", values: { paused: true } }).success).toBe(true);
  });
});
