import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Read-only snapshot of the goal-agent state that lives beside the daemon home.
// U1 keeps the surface deliberately small: list, inspect, and loop health.
// Approve/build RPCs come later, because they need the session principal (D5).

export const AcceptanceCriterionSchema = z.object({
  id: z.string(),
  criterion: z.string(),
  kind: z.enum(["objective_gate", "llm_review"]),
  command: z.string().nullable(),
});

export const GoalRowSchema = z.object({
  id: z.string(),
  owner: z.string().nullable(),
  status: z.string(),
  title: z.string(),
  source: z.string().nullable(),
  acceptance: z.array(AcceptanceCriterionSchema),
  allowPaths: z.array(z.string()),
  forbidPaths: z.array(z.string()),
  mergedSha: z.string().nullable(),
  createdAt: z.string().nullable(),
});

export const ProposalRowSchema = z.object({
  id: z.string(),
  owner: z.string().nullable(),
  status: z.string(),
  title: z.string(),
  evidenceKind: z.string(),
  surface: z.string(),
  risk: z.string(),
  evidence: z.array(z.string()),
});

export const GateResultSchema = z.object({
  label: z.string(),
  passed: z.boolean(),
  exitCode: z.number(),
  command: z.string(),
});

export const RunSummarySchema = z.object({
  goalId: z.string(),
  gates: z.array(GateResultSchema),
  rounds: z.array(z.object({ round: z.number(), passed: z.boolean() })),
  gatesPassed: z.boolean(),
  allRoundsPass: z.boolean(),
  stoppedBecause: z.string().nullable(),
});

export const LoopStatusSchema = z.object({
  running: z.boolean(),
  pid: z.number().nullable(),
  lastTickAt: z.string().nullable(),
  lastIntakeAt: z.string().nullable(),
  lastRsiAt: z.string().nullable(),
  builds: z.number(),
  merges: z.number(),
  proposals: z.number(),
});

export const goalSnapshotRpc = defineRpc({
  name: "goal-agent.snapshot",
  input: z.object({}),
  output: z.object({
    home: z.string(),
    goals: z.array(GoalRowSchema),
    proposals: z.array(ProposalRowSchema),
    runs: z.array(RunSummarySchema),
    loop: LoopStatusSchema,
    readAt: z.string(),
  }),
});

export type GoalRow = z.infer<typeof GoalRowSchema>;
export type ProposalRow = z.infer<typeof ProposalRowSchema>;
export type RunSummary = z.infer<typeof RunSummarySchema>;
export type LoopStatus = z.infer<typeof LoopStatusSchema>;
export type GoalSnapshot = z.infer<typeof goalSnapshotRpc.output>;
