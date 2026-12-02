import { describe, expect, it } from "vitest";
import { migrateStateSettings, stateSettings } from "./settings";

describe("stateSettings", () => {
  it("bumps the host settings schema to version 4", () => {
    expect(stateSettings.version).toBe(4);
  });

  it("keeps legacy project fields optional while exposing workspace defaults", () => {
    const parsed = stateSettings.schema.parse({ stateDir: "/tmp/state" });
    expect(parsed.projectId).toBeUndefined();
    expect(parsed.repoPath).toBeUndefined();
    expect(parsed.workspaceDefaults).toMatchObject({ provider: "codex/gpt-5.4", automationMode: "auto-low-risk" });
  });

  it("migrates legacy single-project policy into workspace defaults", () => {
    const migrated = migrateStateSettings({
      projectId: "project_1",
      repoPath: "/repo",
      provider: "codex/gpt-5.4",
      automationMode: "observe",
      mergeMethod: "rebase",
    });
    expect(migrated).toMatchObject({ projectId: "project_1", repoPath: "/repo" });

    const parsed = stateSettings.schema.parse(migrated);
    expect(parsed.workspaceDefaults.automationMode).toBe("observe");
    expect(parsed.workspaceDefaults.mergeMethod).toBe("rebase");
    expect(parsed.provider).toBe("codex/gpt-5.4");
  });

  it("is idempotent for already-migrated values", () => {
    const once = migrateStateSettings({ stateDir: "/tmp/state" });
    const twice = migrateStateSettings(once);
    expect(twice.workspaceDefaults).toEqual(once.workspaceDefaults);
  });
});
