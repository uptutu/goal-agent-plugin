import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ProjectConfigSchema, ProjectScopeSchema, ProjectSummarySchema } from "./project";

/**
 * Project registry surface.
 *
 * `goal-agent.projects.list` returns one entry per Paseo **Project**, never per Workspace: a
 * Project with five sessions is one row, and a Project with no live session is still a row. The
 * list is driven by the host's project registry, so a Project the plugin has never seen is
 * selectable immediately.
 *
 * The scope is the only identifier a client needs to select a Project. Titles, directories, and
 * branches are host-supplied display data and are never accepted as input.
 */
export const projectListRpc = defineRpc({
  name: "goal-agent.projects.list",
  input: z.object({}),
  output: z.object({ projects: z.array(ProjectSummarySchema) }),
});

/**
 * Binds a Project as the managed scope and returns its persisted configuration.
 *
 * The input field keeps the historical name `workspaceId` so stored state and existing callers
 * stay compatible, but the value is a **Project scope** (`project:v1:<project id>`). A stale
 * client that still sends a Paseo Workspace ID is rejected by the contract, not silently bound.
 */
export const projectSelectRpc = defineRpc({
  name: "goal-agent.project.select",
  input: z.object({ workspaceId: ProjectScopeSchema }),
  output: z.object({
    project: ProjectSummarySchema,
    config: ProjectConfigSchema,
    revision: z.string(),
  }),
});

export type ProjectSelection = z.infer<typeof projectSelectRpc.output>;
