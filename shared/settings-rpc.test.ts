import { describe, expect, it } from "vitest";
import { settingsReadRpc, settingsSaveRpc, workspaceSettingsReadRpc, workspaceSettingsSaveRpc } from "./settings-rpc";

describe("Workspace settings RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [workspaceSettingsReadRpc, workspaceSettingsSaveRpc, settingsReadRpc, settingsSaveRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });

  it("workspaceSettingsReadRpc requires workspaceId", () => {
    expect(workspaceSettingsReadRpc.input.safeParse({}).success).toBe(false);
    expect(workspaceSettingsReadRpc.input.safeParse({ workspaceId: "wks_a" }).success).toBe(true);
  });

  it("workspaceSettingsReadRpc output carries revision and Workspace settings values", () => {
    const parsed = workspaceSettingsReadRpc.output.safeParse({ revision: "r1", values: {} });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.values.paused).toBe(false);
    expect(parsed.success && parsed.data.values.rsiPolicy.enabled).toBe(false);
  });

  it("workspaceSettingsSaveRpc requires workspaceId, revision, and values", () => {
    expect(workspaceSettingsSaveRpc.input.safeParse({ revision: "r1", values: {} }).success).toBe(false);
    expect(workspaceSettingsSaveRpc.input.safeParse({ workspaceId: "wks_a", values: {} }).success).toBe(false);
    expect(workspaceSettingsSaveRpc.input.safeParse({ workspaceId: "wks_a", revision: "r1" }).success).toBe(false);
    expect(workspaceSettingsSaveRpc.input.safeParse({ workspaceId: "wks_a", revision: "r1", values: {} }).success).toBe(true);
  });

  it("accepts a partial Workspace patch without materializing defaults", () => {
    const parsed = workspaceSettingsSaveRpc.input.safeParse({
      workspaceId: "wks_a", revision: "r1", values: { paused: true, rsiPolicy: { enabled: true } },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.values).toEqual({ paused: true, rsiPolicy: { enabled: true } });
  });

  it("Workspace settings values reject client-supplied identity and binding fields", () => {
    for (const key of ["repoPath", "paseoProjectId", "baseBranch", "workspaceId", "boundAt", "lastSeenAt", "bindingVersion", "schemaVersion"]) {
      expect(
        workspaceSettingsSaveRpc.input.safeParse({ workspaceId: "wks_a", revision: "r1", values: { [key]: "x" } }).success,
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

  it("removes the Host pause switch: pause is Workspace-scoped only", () => {
    expect(settingsSaveRpc.input.safeParse({ revision: "r1", values: { ...hostValues, paused: true } }).success).toBe(false);
    expect(workspaceSettingsSaveRpc.input.safeParse({ workspaceId: "wks_a", revision: "r1", values: { paused: true } }).success).toBe(true);
  });
});
