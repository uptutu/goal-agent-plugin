import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ProjectScopeSchema } from "./project";

/**
 * Workspace migration surface. `status` reports the current journal so the client can show which
 * legacy projects are still unmapped; `map-legacy-project` applies one operator decision.
 *
 * Mapping is never automatic from the client's side: the input names an exact legacy project and an
 * exact Project scope, and carries the journal `revision` the operator was looking at, so a
 * concurrent migration run invalidates the decision instead of silently re-owning records.
 */
export const LegacyRecordSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  status: z.string(),
  kind: z.enum(["proposal", "approval", "goal", "rsi", "memory"]),
  /** Source collection; keeps same-ID records from different Legacy collections distinguishable. */
  collection: z.string().min(1).optional(),
});
export type LegacyRecordSummary = z.infer<typeof LegacyRecordSummarySchema>;

const MigrationStatusSchema = z.object({
  /** Current journal revision; empty when no migration has run yet. */
  revision: z.string(),
  /** Legacy project ID → Project scope for every resolved owner. */
  mapped: z.record(z.string(), ProjectScopeSchema).default({}),
  /** Project scope → legacy owner for the manual∪automatic∪mapped union, including ghost owners. */
  owners: z.record(ProjectScopeSchema, z.string().min(1)).optional(),
  /** Legacy project IDs that stay legacy and read-only until an operator maps them. */
  unmapped: z.array(z.string()).default([]),
  /** Ownerless Legacy Goals/RSI/memory/proposals/approvals, surfaced read-only; migration never assigns them. */
  unowned: z.array(LegacyRecordSummarySchema).optional(),
  changedGoals: z.number().int().nonnegative().default(0),
});

export const migrationStatusRpc = defineRpc({
  name: "goal-agent.migration.status",
  input: z.object({}),
  output: MigrationStatusSchema,
});

export const mapLegacyProjectRpc = defineRpc({
  name: "goal-agent.migration.map-legacy-project",
  input: z.object({
    legacyProjectId: z.string().min(1),
    /** Project scope that will own the legacy project. */
    scope: ProjectScopeSchema,
    /** The journal revision the operator decided against; a stale one fails as INVALID_INPUT. */
    revision: z.string().min(1),
  }),
  output: MigrationStatusSchema,
});

export type MigrationStatus = z.infer<typeof MigrationStatusSchema>;
