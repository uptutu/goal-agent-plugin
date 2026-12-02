import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkspaceConfigSchema, WorkspaceIdSchema, WorkspaceSummarySchema } from "./workspace";

export const workspaceListRpc = defineRpc({
  name: "goal-agent.workspaces.list",
  input: z.object({}),
  output: z.object({ workspaces: z.array(WorkspaceSummarySchema) }),
});

export const workspaceSelectRpc = defineRpc({
  name: "goal-agent.workspace.select",
  input: z.object({ workspaceId: WorkspaceIdSchema }),
  output: z.object({
    workspace: WorkspaceSummarySchema,
    config: WorkspaceConfigSchema,
    revision: z.string(),
  }),
});
