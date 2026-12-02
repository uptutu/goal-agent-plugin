# Paseo Workspace Goal Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a Paseo Workspace the single project boundary for Goals, RSI, project memory, nightly reports, settings, and scheduling while preserving the existing isolated-worktree execution and safety gates.

**Architecture:** Add a Workspace domain model and a server-side WorkspaceRegistry/Resolver that treats Paseo workspace IDs as opaque identities and derives directories from Paseo. Keep the Host-level JSON StateStore, add `workspaceId` to business records, scope every RPC and query by Workspace, and migrate legacy project records through exact directory matching plus explicit manual mapping.

**Tech Stack:** TypeScript, React Native, Paseo Plugin SDK 0.17.6, Paseo Client SDK 0.17.6, Zod 4, TanStack Query 5, Vitest 5, Node.js atomic JSON StateStore.

**Scope:** This is a cross-cutting change across more than 8 files and adds Workspace schema, resolver, registry, RPC, ownership, client selection, and migration modules. The four phases are independently mergeable.

**Spec:** [Paseo Workspace Goal Agent 系统设计](/home/alex/codes/goal-agent-plugin/docs/superpowers/specs/2026-12-01-paseo-workspace-design.html)

## Global Constraints

- Paseo minimum remains `>=0.17.6`; do not raise it without evidence from the installed SDK.
- A Workspace ID is an opaque stable string. Compare exact values only; never use it as a filesystem path.
- `stateDir` and global memory remain Host-level. Workspace configuration records use a SHA-256 safe storage key.
- The same repository's different Paseo Worktrees are independent Workspaces with independent Goals and RSI.
- Goal implementation still runs in a new isolated Paseo Worktree; never execute directly in the management Workspace directory.
- No arbitrary shell RPC. Commands remain argv-based with `shell: false`, redaction, truncation, and timeout.
- Existing confirmation, evidence, independent review, permission, HEAD-binding, and veto-window gates remain unchanged.
- Cross-Workspace RPC access must return `NOT_FOUND` or `INVALID_INPUT`; never mutate another Workspace's record.
- Workspace archive, directory loss, or Paseo outage blocks new execution but preserves historical state.
- Migration must be idempotent, journaled, non-destructive, and require a backup before writing.
- Do not commit, push, or open a PR without explicit user authorization.
- Every task ends with focused tests and `npm run typecheck`; run `npm run verify` at each phase boundary.

## Review Focus

- **Same directory, multiple Workspaces:** identity and duplicate detection must use `workspaceId`, never directory alone. Pinned by Task 2 and Task 9 tests.
- **Archived or moved Workspace during a run:** new work is blocked, historical state remains readable, and existing runs keep their execution Worktree. Pinned by Task 2 and Task 8 tests.
- **Cross-Workspace object ID:** a Goal, opportunity, memory, skill, or policy ID from Workspace B must not be mutable through Workspace A. Pinned by Task 6 and Task 11 tests.
- **Ambiguous or unmatched legacy project:** migration must not guess; records remain Legacy until explicit mapping. Pinned by Task 12 tests.
- **Opaque ID or Paseo outage:** storage keys stay safe, list pagination is complete, and persisted snapshots degrade to read-only. Pinned by Task 1, Task 2, and Task 4 tests.

---

## Phase 1 — Workspace identity, selection, and dual-read snapshots

### Task 1: Add Workspace schemas and safe storage keys

**Files:**

- Create: `shared/workspace.ts`
- Create: `server/workspaces/key.ts`
- Create: `server/workspaces/key.test.ts`
- Modify: `shared/settings.ts`

**Interfaces:**

- Produces: `WorkspaceIdSchema`, `WorkspaceSummarySchema`, `WorkspaceConfigSchema`, `WorkspaceDefaultsSchema`, `WorkspaceSettingsSchema`, `WorkspaceConfig`, `WorkspaceSummary`, `WorkspaceDefaults`, `WorkspaceSettings`.
- Produces: `workspaceStateKey(workspaceId: string): string` in `server/workspaces/key.ts`.

- [ ] **Step 1: Write failing tests for opaque IDs and safe keys**

```ts
import { describe, expect, it } from "vitest";
import { workspaceStateKey } from "./key";

describe("workspaceStateKey", () => {
  it("is deterministic, path-safe, and opaque", () => {
    const id = "wks/opaque:value";
    expect(workspaceStateKey(id)).toMatch(/^[a-f0-9]{64}$/);
    expect(workspaceStateKey(id)).not.toContain(id);
    expect(workspaceStateKey(id)).toBe(workspaceStateKey(id));
  });
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `npm test -- server/workspaces/key.test.ts`

Expected: FAIL because `server/workspaces/key.ts` does not exist.

- [ ] **Step 3: Implement the schemas and hash key**

Create `shared/workspace.ts` with:

- `WorkspaceIdSchema = z.string().min(1)`.
- `WorkspaceSummarySchema` fields: `workspaceId`, `title`, `paseoProjectId`, `projectDisplayName`, `directory`, `branch`, `status`, `configured`, `paused`, `available`, `unavailableReason`.
- `WorkspaceConfigSchema` identity fields: `schemaVersion`, `workspaceId`, `paseoProjectId`, `repoPath`, `baseBranch`, `bindingVersion`, `boundAt`, `lastSeenAt`.
- `WorkspaceConfigSchema` policy fields: `provider`, `verificationProfile`, `automationMode`, `nightlyTime`, `timezone`, `vetoWindowMinutes`, `mergeMethod`, `rsiCooldownMinutes`, `rsiPolicy`, `paused`.
- `WorkspaceDefaultsSchema` contains the Host-level defaults used when a Workspace is first bound.
- `WorkspaceSettingsSchema` contains the editable Workspace policy fields and omits all identity and binding fields.

Create `server/workspaces/key.ts` using `createHash("sha256").update(workspaceId).digest("hex")`.

Update `shared/settings.ts` to version 4 and keep `projectId`/`repoPath` as deprecated optional compatibility fields while adding the Workspace default fields.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/workspaces/key.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Leave changes uncommitted. Reviewer checks schema names, opaque-ID handling, and settings migration.

### Task 2: Implement Paseo Workspace resolution and registry

**Files:**

- Create: `server/workspaces/resolver.ts`
- Create: `server/workspaces/registry.ts`
- Create: `server/workspaces/resolver.test.ts`
- Create: `server/workspaces/registry.test.ts`

**Interfaces:**

- Consumes: `WorkspaceConfig`, `WorkspaceSummary`, `WorkspaceDefaults`, `workspaceStateKey`.
- Produces: `ResolvedWorkspace`, `WorkspaceSelection`, `PaseoWorkspaceResolver`, `WorkspaceRegistry`.
- `WorkspaceSelection = { workspace: WorkspaceSummary; config: WorkspaceConfig; revision: string }`.
- `PaseoWorkspaceResolver.list(): Promise<WorkspaceSummary[]>`.
- `PaseoWorkspaceResolver.resolve(workspaceId: string): Promise<ResolvedWorkspace>`.
- `WorkspaceRegistry.select(workspaceId: string): Promise<WorkspaceSelection>`.
- `WorkspaceRegistry.get(workspaceId: string): Promise<WorkspaceConfig | null>`.
- `WorkspaceRegistry.list(): Promise<WorkspaceConfig[]>`.

- [ ] **Step 1: Write failing resolver tests**

```ts
it("lists every page without background workspaces", async () => {
  // Assert both pages are returned and includeBackground is false.
});

it("resolves by exact opaque workspace ID", async () => {
  // Assert repoPath equals workspaceDirectory, not client input.
});

it("marks archived or missing workspaces unavailable", async () => {
  // Assert available=false and history is not deleted.
});

it("degrades to persisted config when the Paseo list fails", async () => {
  // Assert registry.get works while resolver.list rejects.
});
```

- [ ] **Step 2: Write failing registry tests**

```ts
it("creates a config keyed by the hash of the workspace ID", async () => {
  const result = await registry.select("wks/opaque:value");
  expect(result.config.workspaceId).toBe("wks/opaque:value");
  const key = workspaceStateKey("wks/opaque:value");
  expect(await store.read("workspace-configs", key)).not.toBeNull();
});

it("keeps same-directory workspaces independent", async () => {
  await registry.select("wks_a");
  await registry.select("wks_b");
  const ids = (await registry.list()).map((item) => item.workspaceId);
  expect(ids.sort()).toEqual(["wks_a", "wks_b"]);
});
```

- [ ] **Step 3: Run tests and verify they fail**

Run: `npm test -- server/workspaces/resolver.test.ts server/workspaces/registry.test.ts`

Expected: FAIL because the modules do not exist.

- [ ] **Step 4: Implement resolver and registry**

Implement pagination through `paseo.workspaces.list` until `pageInfo.nextCursor` is null, with `includeBackground: false`. Resolve single Workspaces with `paseo.workspaces.ref(workspaceId).refresh()`. Reject background Workspaces for management selection with `INVALID_INPUT`. Treat `workspaceDirectory` as the execution directory and `projectRootPath` as project metadata. Set `available=false` for archived, missing, or inaccessible Workspaces.

Implement `WorkspaceRegistry` on top of `StateStore` and `workspaceStateKey`. `select` validates through the resolver, creates a version-2 config from Host defaults when absent, updates `lastSeenAt`, and returns a revision hash of the operational config fields excluding `lastSeenAt`.

- [ ] **Step 5: Run tests and typecheck**

Run: `npm test -- server/workspaces/resolver.test.ts server/workspaces/registry.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Stop for review**

Reviewer checks pagination, exact ID comparison, directory source, archive behavior, and same-directory isolation.

### Task 3: Add Workspace list/select RPCs

**Files:**

- Create: `shared/workspace-rpc.ts`
- Create: `server/workspaces/api.ts`
- Create: `server/workspaces/api.test.ts`
- Modify: `index.server.ts`

**Interfaces:**

- Produces: `workspaceListRpc`, `workspaceSelectRpc`.
- `workspaceListRpc`: input `{}`, output `{ workspaces: WorkspaceSummary[] }`.
- `workspaceSelectRpc`: input `{ workspaceId: string }`, output `{ workspace: WorkspaceSummary; config: WorkspaceConfig; revision: string }`.
- Produces: `registerWorkspaceApi(server, { registry })`.

- [ ] **Step 1: Write failing RPC tests**

```ts
it("rejects selecting an unknown workspace", async () => {
  await expect(select({ workspaceId: "missing" }))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("keeps revision stable when only lastSeenAt changes", async () => {
  const first = await select({ workspaceId: "wks_a" });
  const second = await select({ workspaceId: "wks_a" });
  expect(first.revision).toBe(second.revision);
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/workspaces/api.test.ts`

Expected: FAIL because the RPC contracts and API module do not exist.

- [ ] **Step 3: Implement RPC contracts and registration**

Add the two contracts to `shared/workspace-rpc.ts`. Add `registerWorkspaceApi` and call it from `index.server.ts` after the registry is constructed. Map resolver/registry errors to existing `DomainError` codes.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/workspaces/api.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Reviewer checks that no client-supplied path is accepted and that errors use existing domain codes.

### Task 4: Add Workspace picker and dual-read snapshot

**Files:**

- Create: `client/workspace-picker.tsx`
- Create: `client/use-workspace-selection.ts`
- Modify: `shared/snapshot.ts`
- Modify: `server/snapshot.ts`
- Modify: `server/snapshot.test.ts`
- Modify: `client/screen.tsx`
- Modify: `client/rsi-screen.tsx`
- Modify: `client/sidebar-item.tsx`

**Interfaces:**

- Consumes: `workspaceListRpc`, `workspaceSelectRpc`, `goalSnapshotRpc`.
- Produces: `WorkspacePicker`, `useWorkspaceSelection`.
- `goalSnapshotRpc.input` accepts optional `workspaceId` during Phase 1.
- `readSnapshot(options)` accepts optional `workspaceId` and optional `workspace` summary.

- [ ] **Step 1: Write failing snapshot tests**

```ts
it("returns only records for the requested workspace", () => {
  const snapshot = readSnapshot({ stateDir, workspaceId: "wks_a" });
  const goals = snapshot.goals.every(
    (goal) => goal.workspaceId === "wks_a",
  );
  expect(goals).toBe(true);
  const reports = snapshot.rsiReports.every(
    (report) => report.workspaceId === "wks_a",
  );
  expect(reports).toBe(true);
});

it("preserves legacy global reads when workspaceId is omitted", () => {
  const snapshot = readSnapshot({ stateDir });
  expect(snapshot.goals).toHaveLength(2);
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/snapshot.test.ts`

Expected: FAIL because workspace filtering is not implemented.

- [ ] **Step 3: Implement snapshot filtering and client selection**

Add `workspaceId` to snapshot row schemas as optional during Phase 1. Filter Goals, executions, evidence, lessons, nightly reports, events, RSI reports, opportunities, project memories, skill proposals, policy suggestions, and maintenance runs when `workspaceId` is present. Derive `runs` from the filtered Goal IDs. Keep legacy proposals and approvals only in the no-Workspace legacy snapshot until migration gives them an owner. Compute metrics from the filtered records. Read Workspace RSI state from `rsi-cycles`, not the legacy `rsi` collection. Keep the no-argument snapshot behavior unchanged.

Implement `WorkspacePicker` with search, project name, branch, status, and unavailable reason. Implement `useWorkspaceSelection` to load the list, call `workspaceSelectRpc` on selection, and expose `{ workspaces, selectedWorkspaceId, selectWorkspace, workspace, config, revision }`.

Update `GoalAgentScreen` and `RsiScreen` query keys to `["goal-agent", "snapshot", workspaceId]`. Clear Goal selection and drafts on Workspace change. Keep sidebar badge aggregate behavior unchanged.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/snapshot.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Run Phase 1 verification**

Run: `npm run verify`

Expected: PASS.

- [ ] **Step 6: Stop for review**

Reviewer checks empty/offline/archived states, query-cache isolation, and legacy compatibility.

---

## Phase 2 — Workspace-scoped Goals and execution

### Task 5: Upgrade Goal identity and GoalService

**Files:**

- Modify: `shared/model.ts`
- Modify: `server/goals/service.ts`
- Modify: `server/goals/service.test.ts`
- Modify: `server/state/migrations.test.ts`

**Interfaces:**

- Produces: `GoalRecordSchema` accepting schema v1 legacy records and schema v2 records with required `workspaceId`.
- `GoalService.create(input: { workspaceId: string; rawInput: string; source?: GoalSource }): Promise<GoalRecord>`.
- `GoalService.list(workspaceId?: string): Promise<GoalRecord[]>`.
- `GoalService.get(goalId: string, expectedWorkspaceId?: string): Promise<GoalRecord>`.

- [ ] **Step 1: Write failing GoalService tests**

```ts
it("creates a v2 goal owned by the selected workspace", async () => {
  const goal = await service.create({
    workspaceId: "wks_a",
    rawInput: "Ship feature",
  });
  expect(goal.schemaVersion).toBe(2);
  expect(goal.workspaceId).toBe("wks_a");
});

it("does not return another workspace's goal", async () => {
  await expect(service.get(goalB.id, "wks_a"))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("lists only the requested workspace", async () => {
  const ids = (await service.list("wks_a")).map((goal) => goal.id);
  expect(ids).toEqual([goalA.id]);
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/goals/service.test.ts`

Expected: FAIL because `workspaceId` is not part of creation or lookup.

- [ ] **Step 3: Implement Goal schema and service changes**

Allow schema v1 and v2 during transition. Require `workspaceId` for v2 and retain optional legacy `projectId`. Update `create`, `list`, and `get`; `get` with `expectedWorkspaceId` must throw `NOT_FOUND` on mismatch.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/goals/service.test.ts server/state/migrations.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Reviewer checks v1 parsing, v2 creation, and ownership mismatch behavior.

### Task 6: Scope Goal RPCs and server handlers

**Files:**

- Create: `server/workspaces/ownership.ts`
- Create: `server/workspaces/ownership.test.ts`
- Modify: `shared/rpc.ts`
- Modify: `shared/rpc.test.ts`
- Modify: `index.server.ts`

**Interfaces:**

- Produces: `requireWorkspaceRecord<T>(store, collection, id, workspaceId): Promise<T>`.
- All Goal RPC inputs gain `workspaceId: string`.
- `goalCreateRpc` replaces `projectId` with `workspaceId`.

- [ ] **Step 1: Write failing ownership and RPC tests**

```ts
it("rejects a goal action from another workspace", async () => {
  await expect(requireWorkspaceRecord(store, "goals", goalB.id, "wks_a"))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("requires workspaceId on goal creation", () => {
  const parsed = goalCreateRpc.input.safeParse({ rawInput: "x" });
  expect(parsed.success).toBe(false);
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/workspaces/ownership.test.ts shared/rpc.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement ownership helper and update handlers**

Add `requireWorkspaceRecord` and use it in every Goal RPC handler before mutation. Update `clarify` to load the Workspace config by `goal.workspaceId`; remove the `currentProject` check from Goal creation.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/workspaces/ownership.test.ts shared/rpc.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Reviewer checks every Goal mutation path, including questionnaire, risk approval, and clarification callbacks.

### Task 7: Bind execution runs to the management Workspace

**Files:**

- Modify: `shared/model.ts`
- Modify: `server/execution/paseo.ts`
- Modify: `server/execution/paseo.test.ts`
- Modify: `server/execution/pipeline.ts`
- Create: `server/execution/pipeline.test.ts`
- Modify: `server/delivery/github.ts`
- Modify: `server/security/policy.ts`

**Interfaces:**

- Produces: `WorkflowRun.ownerWorkspaceId`.
- `PaseoExecutor.startRun(workspace: WorkspaceConfig, goal: GoalRecord, run: WorkflowRun)`.
- `WorkflowPipeline.run/resumeExisting/resumePr` accept `WorkspaceConfig`.
- `ProjectConfig` remains only for legacy migration reads; runtime signatures use `WorkspaceConfig`.
- `GitHubDelivery.createPr` and all branch-base reads use `WorkspaceConfig.baseBranch`.

- [ ] **Step 1: Write failing executor and pipeline tests**

```ts
it("creates an owned execution worktree", async () => {
  await executor.startRun(workspaceA, goalA, run);
  expect(paseo.workspaces.create).toHaveBeenCalledWith(
    expect.objectContaining({
      source: expect.objectContaining({
        cwd: workspaceA.repoPath,
        baseBranch: workspaceA.baseBranch,
      }),
      metadata: expect.objectContaining({
        ownerWorkspaceId: "wks_a",
        goalId: goalA.id,
      }),
    }),
  );
  expect(run.ownerWorkspaceId).toBe("wks_a");
});

it("keeps verification and merge gates bound to the same config", () => {
  // Assert evaluateMerge receives workspaceA, not a global project.
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/execution/paseo.test.ts server/execution/pipeline.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement execution ownership**

Add `ownerWorkspaceId` to new runs. Use `WorkspaceConfig.repoPath` and `baseBranch` for worktree creation. Add `ownerWorkspaceId` to execution Workspace metadata. Update pipeline, delivery, policy, and analysis call sites from `ProjectConfig.defaultBranch` to `WorkspaceConfig.baseBranch`; keep `ProjectConfig` only for legacy migration reads.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/execution/paseo.test.ts server/execution/pipeline.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Reviewer checks no execution uses a global repository path and that existing HEAD/evidence gates are unchanged.

### Task 8: Make scheduling Workspace-aware

**Files:**

- Modify: `server/scheduler.ts`
- Modify: `server/scheduler.test.ts`
- Modify: `index.server.ts`
- Modify: `server/recovery.ts`
- Modify: `server/recovery.test.ts`

**Interfaces:**

- `SchedulerServices.run(workspaceId: string, goal: GoalRecord)`.
- `SchedulerServices.scan/nightly/maintenance(workspaceId: string)`.
- `SchedulerOptions.isWorkspaceAvailable?(workspaceId: string): Promise<boolean>`.
- Scheduler enumerates `workspace-configs`, skips paused/unavailable/unmapped entries, and loads each Goal's Workspace config.

- [ ] **Step 1: Write failing scheduler tests**

```ts
it("runs a goal with its own workspace config", async () => {
  await scheduler.tick();
  expect(services.run).toHaveBeenCalledWith(
    "wks_a",
    expect.objectContaining({ id: goalA.id }),
  );
});

it("skips paused, unavailable, and unmapped workspaces", async () => {
  // Seed paused wks_b, unavailable wks_c, and an unmapped legacy goal.
  // Assert no run call is made for those records.
});

it("keeps one active goal per workspace", async () => {
  // Seed two ready goals in wks_a; assert the second waits.
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/scheduler.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement scheduler and boot changes**

Remove the `currentProject` execution gate. Resolve Workspace configs per Goal and call `isWorkspaceAvailable` before run, scan, nightly, or maintenance work. Keep the existing sequential `await services.run(...)` behavior for global serial execution. Skip Goals without a Workspace mapping. Update recovery cooldown writes to use `goal.workspaceId` and the `rsi-cycles` collection.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/scheduler.test.ts server/recovery.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Run Phase 2 verification**

Run: `npm run verify`

Expected: PASS.

- [ ] **Step 6: Stop for review**

Reviewer checks concurrency, paused/unmapped behavior, restart recovery, and per-Workspace configuration.

---

## Phase 3 — Workspace-scoped RSI, memory, nightly, and settings

### Task 9: Scope RSI records and services

**Files:**

- Modify: `shared/rsi-model.ts`
- Modify: `server/rsi/analysis.ts`
- Modify: `server/rsi/analysis.test.ts`
- Modify: `server/rsi/service.ts`
- Modify: `server/rsi/service.test.ts`
- Modify: `server/rsi/opportunities.ts`
- Modify: `server/rsi/opportunities.test.ts`
- Modify: `server/rsi/coordinator.ts`
- Modify: `server/rsi/coordinator.test.ts`

**Interfaces:**

- RSI Report, Opportunity, SkillProposal, PolicySuggestion, and MaintenanceRun gain `workspaceId`.
- `ProjectRsiService.scan(workspace: WorkspaceConfig, trigger, goals)` filters by `workspace.workspaceId`.
- `OpportunityService.create` fingerprints and deduplicates within `workspaceId`.
- `RsiScanCoordinator` stores locks and cooldowns by `workspaceId`.

- [ ] **Step 1: Write failing RSI isolation tests**

```ts
it("does not deduplicate opportunities across workspaces", async () => {
  const a = await opportunities.create({
    ...candidate,
    workspaceId: "wks_a",
  });
  const b = await opportunities.create({
    ...candidate,
    workspaceId: "wks_b",
  });
  expect(a.opportunity.id).not.toBe(b.opportunity.id);
});

it("scans only goals from the selected workspace", async () => {
  await service.scan(workspaceA, "manual", [goalA, goalB]);
  expect(analysis.run).toHaveBeenCalledWith(
    expect.objectContaining({ goals: [goalA] }),
  );
});

it("keeps cooldown state independent per workspace", async () => {
  await coordinator.onMerged("wks_a", now, 60);
  const result = await coordinator.run(workspaceB, scan);
  expect(result.status).not.toBe("cooling-down");
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/rsi/analysis.test.ts server/rsi/service.test.ts server/rsi/opportunities.test.ts server/rsi/coordinator.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement RSI Workspace scoping**

Add `workspaceId` to schemas and all constructors. Replace `projectId` in fingerprints, duplicate filters, report scope, coordinator keys, and audit details with `workspaceId`. Keep optional legacy `projectId` during migration. Filter Goals before analysis and before auto-execution handoff.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/rsi/analysis.test.ts server/rsi/service.test.ts server/rsi/opportunities.test.ts server/rsi/coordinator.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Reviewer checks auto-implemented Goals inherit the same Workspace and no cross-Workspace opportunity can be approved.

### Task 10: Scope memory, nightly, and maintenance

**Files:**

- Modify: `shared/rsi-model.ts`
- Modify: `server/memory/store.ts`
- Modify: `server/memory/store.test.ts`
- Modify: `server/memory/ingestion.ts`
- Modify: `server/memory/ingestion.test.ts`
- Modify: `server/memory/retrieval.ts`
- Modify: `server/memory/retrieval.test.ts`
- Modify: `server/memory/promotion.ts`
- Modify: `server/memory/promotion.test.ts`
- Modify: `server/memory/maintenance.ts`
- Modify: `server/memory/maintenance.test.ts`
- Modify: `server/learning/nightly.ts`
- Create: `server/learning/nightly.test.ts`
- Modify: `server/rsi/scheduler.ts`
- Create: `server/rsi/scheduler.test.ts`

**Interfaces:**

- `MemoryRecord.workspaceId` for project memory; global memory has no single Workspace.
- `MemoryStore.listProject(workspaceId)`.
- `RetrievalInput.workspaceId`.
- `NightlyRunner.run(workspace: WorkspaceConfig, date)` uses `${workspace.workspaceId}-${date}`.
- Maintenance and RSI schedule keys use `workspaceId`.

- [ ] **Step 1: Write failing isolation tests**

```ts
it("does not inject project memory from another workspace", async () => {
  const result = await retrieveMemories({
    store,
    workspaceId: "wks_a",
    globalMemoryMode: "read-only",
  });
  const scoped = result.every((item) =>
    item.record.scope === "global" || item.record.workspaceId === "wks_a",
  );
  expect(scoped).toBe(true);
});

it("requires two distinct workspace IDs for global promotion", () => {
  const same = evaluatePromotion({
    ...memory,
    projects: ["wks_a", "wks_a"],
  });
  const different = evaluatePromotion({
    ...memory,
    projects: ["wks_a", "wks_b"],
  });
  expect(same.allowed).toBe(false);
  expect(different.allowed).toBe(true);
});

it("keeps nightly reports and lessons workspace-scoped", async () => {
  await runner.run(workspaceA, "2026-12-01");
  await runner.run(workspaceB, "2026-12-01");
  const ids = (await store.list("nightly"))
    .map((item) => item.workspaceId)
    .sort();
  expect(ids).toEqual(["wks_a", "wks_b"]);
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/memory server/learning/nightly.test.ts server/rsi/scheduler.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement Workspace scoping**

Filter project memory by `workspaceId`, keep global memory Host-level, and record source Workspace IDs in `projects`. Scope nightly event reads, lesson merges, promotion Goals, maintenance runs, and schedule keys by Workspace. Update user-facing promotion copy from「两个项目」to「两个 Workspace」.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- server/memory server/learning/nightly.test.ts server/rsi/scheduler.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Stop for review**

Reviewer checks global promotion, purge behavior, nightly idempotency, and cross-Workspace memory leakage.

### Task 11: Scope RSI RPCs, settings, and screens

**Files:**

- Modify: `shared/rsi-rpc.ts`
- Create: `shared/rsi-rpc.test.ts`
- Modify: `shared/settings-rpc.ts`
- Create: `shared/settings-rpc.test.ts`
- Modify: `server/rsi-api.ts`
- Modify: `server/rsi-api.test.ts`
- Modify: `client/rsi-screen.tsx`
- Modify: `client/settings-screen.tsx`
- Modify: `client/goal-composer.tsx`
- Modify: `client/goal-workspace.tsx`
- Modify: `client/goal-views.tsx`
- Modify: `client/overview-view.tsx`

**Interfaces:**

- All RSI RPC inputs gain `workspaceId`.
- `workspaceSettingsReadRpc`: input `{ workspaceId }`, output `{ revision, values: WorkspaceSettings }`.
- `workspaceSettingsSaveRpc`: input `{ workspaceId, revision, values: WorkspaceSettings }`, output `{ revision, values: WorkspaceSettings }`.
- Existing `settingsReadRpc/settingsSaveRpc` become Host runtime settings only.
- `SettingsScreen` receives `workspaceId` and renders separate Host and Workspace sections.

- [ ] **Step 1: Write failing contract and API tests**

```ts
it("rejects an RSI decision for another workspace", async () => {
  await expect(decide({
    workspaceId: "wks_a",
    opportunityId: opportunityB.id,
    decision: "reject",
    reason: "x",
  })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("rejects stale workspace settings revisions", async () => {
  await expect(save({
    workspaceId: "wks_a",
    revision: "stale",
    values,
  })).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- shared/rsi-rpc.test.ts shared/settings-rpc.test.ts server/rsi-api.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement RPC and UI changes**

Add `workspaceId` to all RSI contracts and validate object ownership in `registerRsiApi`. Project-scoped objects must match `workspaceId`; global memory may be purged from any Workspace only with the existing explicit reason and confirmation. Split Host and Workspace settings contracts. Update RSI screen query keys and mutations. Pass `workspaceId` through Goal composer, detail, evidence, execution, and overview callbacks. Make repository path and Paseo project fields read-only in Workspace settings.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- shared/rsi-rpc.test.ts shared/settings-rpc.test.ts server/rsi-api.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Run Phase 3 verification**

Run: `npm run verify`

Expected: PASS.

- [ ] **Step 6: Stop for review**

Reviewer checks every mutation includes Workspace context and every screen clears transient state on Workspace change.

---

## Phase 4 — Migration, cleanup, and real-host acceptance

### Task 12: Implement journaled Workspace migration and manual mapping

**Files:**

- Create: `server/state/workspace-migration.ts`
- Create: `server/state/workspace-migration.test.ts`
- Create: `shared/migration-rpc.ts`
- Create: `shared/migration-rpc.test.ts`
- Create: `server/workspaces/migration-api.ts`
- Create: `server/workspaces/migration-api.test.ts`
- Modify: `index.server.ts`
- Modify: `client/screen.tsx`

**Interfaces:**

- Produces: `migrateWorkspaceState(input: { store: StateStore; paseo: PaseoApi; root: string; now?: () => string }): Promise<WorkspaceMigrationReport>`.
- Produces: `mapLegacyProject(input: { store: StateStore; registry: WorkspaceRegistry; legacyProjectId: string; workspaceId: string; revision: string }): Promise<WorkspaceMigrationReport>`.
- `migrationStatusRpc`: input `{}`, output `{ revision, mapped: Record<string, string>, unmapped: string[], changedGoals: number }`.
- `mapLegacyProjectRpc`: input `{ legacyProjectId, workspaceId, revision }`, output `{ revision, mapped: Record<string, string>, unmapped: string[], changedGoals: number }`.

- [ ] **Step 1: Write failing migration tests**

```ts
it("automaps one exact match and backfills records", async () => {
  const report = await migrateWorkspaceState({ store, paseo, root });
  expect(report.mapped["project_1"]).toBe("wks_a");
  expect((await store.read("goals", goalA.id))?.workspaceId).toBe("wks_a");
});

it("does not guess when zero or multiple workspaces match", async () => {
  const report = await migrateWorkspaceState({ store, paseo, root });
  expect(report.unmapped).toContain("project_1");
  const stored = await store.read("goals", goalA.id);
  expect(stored?.workspaceId).toBeUndefined();
});

it("is idempotent and preserves a journal", async () => {
  await migrateWorkspaceState({ store, paseo, root });
  const second = await migrateWorkspaceState({ store, paseo, root });
  expect(second.changedGoals).toBe(0);
  expect(await store.read("meta", "workspace-migration")).not.toBeNull();
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- server/state/workspace-migration.test.ts shared/migration-rpc.test.ts server/workspaces/migration-api.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement migration and mapping RPCs**

Before writing, copy `stateDir` to a sibling backup directory. Paginate all non-background Paseo Workspaces. Match legacy `repoPath` by exact resolved path against `workspaceDirectory` or `projectRootPath`. Write a journal to `meta/workspace-migration`. Backfill `workspaceId` in Goals, RSI reports, opportunities, memories, skill proposals, policy suggestions, maintenance runs, lessons, nightly reports, and events. Set `WorkflowRun.ownerWorkspaceId` from its Goal, and backfill effects and locks through their `goalId`. Migrate `rsi-cycles` and `rsi-schedule` keys through the project-to-Workspace mapping. Records with zero or multiple matches remain unmapped.

Implement `migrationStatusRpc` and `mapLegacyProjectRpc`; manual mapping requires the current journal revision and reruns the same idempotent backfill.

- [ ] **Step 4: Add the Legacy mapping banner**

Update `GoalAgentScreen` to show unmapped Legacy projects when the journal reports them. The banner opens a Workspace picker and calls `mapLegacyProjectRpc`; it must not offer automatic guessing.

- [ ] **Step 5: Run tests and typecheck**

Run: `npm test -- server/state/workspace-migration.test.ts shared/migration-rpc.test.ts server/workspaces/migration-api.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Stop for review**

Reviewer checks backup creation, exact matching, journal idempotency, every migrated collection, and manual mapping authorization.

### Task 13: Remove legacy write paths and complete acceptance

**Files:**

- Modify: `shared/model.ts`
- Modify: `shared/settings.ts`
- Modify: `shared/snapshot.ts`
- Modify: `server/snapshot.ts`
- Modify: `server/state/migrations.ts`
- Modify: `index.server.ts`
- Modify: `README.md`
- Modify: `OVERVIEW.md`
- Modify: `docs/goal-agent-operations.md`
- Modify: `docs/rsi-memory-operations.md`

**Interfaces:**

- Remove deprecated `ProjectConfig` write paths and Host-level `projectId`/`repoPath` as identity inputs.
- Keep read-only Legacy migration access until the user confirms all records are mapped.
- `goalSnapshotRpc.input.workspaceId` becomes required.

- [ ] **Step 1: Add regression tests for the final contract**

```ts
it("requires workspaceId for snapshots", () => {
  expect(goalSnapshotRpc.input.safeParse({}).success).toBe(false);
});

it("does not write new records with legacy projectId", async () => {
  const goal = await service.create({
    workspaceId: "wks_a",
    rawInput: "x",
  });
  expect(goal.projectId).toBeUndefined();
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm test -- shared/rpc.test.ts server/goals/service.test.ts`

Expected: FAIL until the final contract is enforced.

- [ ] **Step 3: Remove legacy write paths**

Make `workspaceId` required in the snapshot RPC. Remove `projectId` from new Goal and Workspace config writes. Remove `currentProject` and Host-level repository identity from boot. Keep Legacy records readable through the migration journal.

- [ ] **Step 4: Update operational documentation**

Document Workspace selection, Host vs Workspace settings, migration backup and manual mapping, archive/outage behavior, and the new acceptance checklist. Remove instructions that tell users to configure `repoPath` as project identity.

- [ ] **Step 5: Run full verification**

Run: `npm run verify`

Expected: PASS.

- [ ] **Step 6: Run real 真实 Paseo acceptance**

Run:

```bash
paseo plugin ls goal-agent
paseo plugin reload goal-agent
paseo plugin logs goal-agent
```

Manual checks:

- Select Workspace A and B; Goals, RSI, memory, and settings do not mix.
- Create and confirm a Goal in A; execution Worktree metadata contains `ownerWorkspaceId=A`.
- Run RSI in A; reports and opportunities belong only to A.
- Archive A; history remains readable and no new execution starts.
- Restore A; existing state remains usable.
- Restart with a pending or unknown effect; recovery still reconciles correctly.
- Verify desktop, narrow-window, and dark-theme layouts.

Record any check that cannot run as **Not run** with the reason.

- [ ] **Step 7: Stop for final review**

Leave changes uncommitted unless the user explicitly authorizes a commit. Reviewer checks the full branch against the approved design and the Review Focus list.

---

## Execution Handoff

The four phases are independently mergeable. Phase 1 preserves old behavior while adding Workspace browsing; Phase 2 makes Goals Workspace-scoped; Phase 3 isolates RSI and memory; Phase 4 migrates legacy data and removes old identity writes.

No task may commit without explicit user authorization. After each task, run the listed tests and typecheck. After each phase, run `npm run verify`. Real 真实 Paseo checks that cannot be executed must be recorded as **Not run**.
