# Knowledge activation and scoped search

Two Project-scoped RPCs turn a collected memory candidate into validated memory that a run can
actually use. The contracts live in `shared/knowledge-rpc.ts`; the server behaviour lives in
`server/knowledge-api.ts`, `server/memory/decision.ts`, and `server/memory/retrieval.ts`.

Both RPCs keep the `workspaceId` field name for wire compatibility while the value is a
Project scope (`project:v1:<project id>`), the same rule every other Goal RPC follows. A stale
client that sends a real Paseo Workspace ID fails at the contract boundary.

## `goal-agent.knowledge.search`

Read-only. It never writes a memory record, so no usage counter moves on a read.

Input: `workspaceId`, plus optional `taskType`, `paths`, `technologies`, `keywords`, and
`maxTokens`. Every list is capped at 20 entries, `maxTokens` is capped at 8000, and the default
budget is 2000 tokens.

Output: `selected` (records with `score` and the `reasons` each was selected for) plus the
formatted `context` block, `maxTokens`, and `usedTokens`.

Rules:

- **Scope.** Project memory is the memory the requesting scope owns. Host-level global memory
  is only read when `globalMemoryMode` is `read-only` or `propose`; with `off` it is never
  listed. Project memory ranks ahead of global memory inside a Project.
- **Eligibility.** A record is injectable only when it is `active`, clears the confidence floor
  (`0.6`), and really carries the scope it claims. A project-scoped `global-candidate` is not
  project memory: it travels the global promotion path instead.
- **Budget and agreement.** The budget is measured on the exact text the context renders, header
  included, so the selected list always fits its budget and the context holds every selected
  record and nothing else. A budget too small for the preamble injects nothing.
- **Availability.** The search only reads local state. It stays available while the host or the
  Project is unreachable.

## `goal-agent.knowledge.memory.decision`

Explicit activation or deprecation of one Project memory, under an expected-version check.

Input: `workspaceId`, `memoryId`, `expectedVersion`, `decision` (`activate` or `deprecate`),
and a non-empty `reason`.

Rules:

- **Project-only read.** The decision reads the Project store only. A record that is not project
  memory — including Host-level global memory with the same id — is `NOT_FOUND`, the same
  answer as a record that does not exist, so the decision never reveals that a global record
  exists.
- **Ownership.** Only a record whose explicit owner equals the requesting scope may change.
  Another Project's memory and a legacy ownerless record are both `NOT_FOUND`.
- **Version.** `expectedVersion` must equal the stored version; a mismatch is `GOAL_CHANGED`.
- **Status.** A conflicted memory needs review before it can change (`INVALID_TRANSITION`).
  Activation applies to a candidate, deprecation to an active memory.
- **Activation gates.** The candidate must carry review evidence, hold a confidence of at least
  `0.6`, and the Project must be active and available. The availability check is the injected
  `assertCanActivate` callback; when it is missing the decision fails closed with
  `PERMISSION_REQUIRED` instead of activating without a gate.
- **Deprecation is recovery.** It does not consult the availability gate, so a paused or
  unavailable Project can still retire a memory that no longer holds.
- **Concurrent edits.** The mutation is a compare-and-swap against the full stored snapshot, not
  only version, status, and owner. Ingestion updates provenance without bumping the version, so
  a snapshot comparison is what keeps a concurrent ingestion edit from being overwritten. A
  lost race is reported as `GOAL_CHANGED`.
- **Audit.** The `knowledge.memory.decision` event is content-free: it records the scope, the
  memory id, the decision, and the version transition, and never copies the memory's rule,
  evidence, or any free text.

## Error codes

| Code | Meaning |
| --- | --- |
| `NOT_FOUND` | The memory does not exist for this scope: missing, another Project's, ownerless, or not project memory. |
| `GOAL_CHANGED` | The stored version differs from `expectedVersion`, or the record changed during the decision. |
| `INVALID_TRANSITION` | The status does not allow the decision: conflicted, or deprecating a memory that was never active. |
| `INVALID_INPUT` | The candidate misses the review evidence or the confidence floor, or the reason is missing. |
| `PERMISSION_REQUIRED` | The Project availability gate is missing or refused the activation. |
| `STATE_CORRUPT` | The stored record does not match the memory schema. |

## Wiring

`registerKnowledgeApi(server, services)` accepts the services directly or a resolver that
builds them per call, matching the other API registrations in the plugin. The services are:

```ts
{
  store: StateStore;
  memoryStore: MemoryStore;
  globalMemoryMode: "off" | "read-only" | "propose";
  assertCanActivate?: (workspaceId: string) => Promise<void>;
}
```

`store` must be the Project store that backs `memoryStore`: the decision reads and writes
through it. `assertCanActivate` is the Project availability gate — wire it to the same active
Project check that goal creation uses.
