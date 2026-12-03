import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ProjectScopeSchema } from "./project";

const workflowOutput = z.object({
  workflow: z.object({
    status: z.enum(["ready", "missing", "incomplete", "unavailable"]),
    files: z.array(z.object({ path: z.string(), exists: z.boolean(), readable: z.boolean() })),
    missingPaths: z.array(z.string()),
    branches: z.array(z.object({ name: z.enum(["main", "dev"]), sha: z.string().nullable() })),
    missingBranches: z.array(z.string()),
    pendingBranchReview: z.boolean().optional(),
  }),
});

export const projectWorkflowRpc = defineRpc({
  name: "goal-agent.project.workflow",
  input: z.object({ workspaceId: ProjectScopeSchema }),
  output: workflowOutput,
});

export const projectWorkflowInitializeRpc = defineRpc({
  name: "goal-agent.project.workflow-initialize",
  input: z.object({ workspaceId: ProjectScopeSchema, provider: z.string().min(1).optional() }),
  output: z.unknown(),
});
