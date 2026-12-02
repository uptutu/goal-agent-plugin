import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ProjectDefaultsSchema, ProjectConfigSchema, projectScope } from "../../shared/project";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { ProjectRegistry } from "./registry";

const NOW = "2026-12-02T00:00:00.000Z";
const SCOPE = projectScope("proj_a");

describe("ProjectRegistry", () => {
  it("keeps conflict settings until an explicit unpause save resolves them", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-registry-"));
    const store = new StateStore(root);
    const config = ProjectConfigSchema.parse({
      schemaVersion: 3, scope: SCOPE, projectId: "proj_a", repoPath: "/repo", kind: "git",
      baseBranch: "main", boundAt: NOW, lastSeenAt: NOW, paused: true,
      conflictReason: "Conflicting configurations: provider",
    });
    await store.write("project-configs", workspaceStateKey(SCOPE), config);
    const registry = new ProjectRegistry({
      store,
      resolver: {
        resolve: async () => ({
          summary: {
            scope: SCOPE, projectId: "proj_a", title: "Project", directory: "/repo", branch: "main",
            kind: "git", status: "active", configured: false, paused: false, available: true,
            unavailableReason: null, activeWorkspaces: 0, workspaceCount: 0,
          },
          repoPath: "/repo", baseBranch: "main", projectKind: "git",
        }),
      },
      defaults: ProjectDefaultsSchema.parse({}),
      clock: () => NOW,
    });

    const selected = await registry.select(SCOPE);
    const saved = await registry.saveSettings({
      workspaceId: SCOPE,
      revision: selected.revision,
      values: { automationMode: "observe", paused: false },
    });

    expect(saved.values).toMatchObject({ automationMode: "observe", paused: false });
    expect(await registry.get(SCOPE)).toMatchObject({ conflictReason: null, paused: false });
    await rm(root, { recursive: true, force: true });
  });
});
