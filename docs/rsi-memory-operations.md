# RSI and memory operations

## Configuration

RSI is scoped to one Paseo Project: reports, opportunities, cooldowns, and project memory belong to the
Project selected in the console. Multiple sessions of that Project share the same history.

Automatic implementation is disabled by default. `rsiPolicy` is **per-Project** — edit it in the Project section
of settings. Host settings retain the compatibility key `workspaceDefaults.rsiPolicy` for new-Project defaults;
changing those defaults never alters an already-bound Project.

- `enabled`: master switch for automatic implementation.
- `allowedOpportunityTypes`: opportunity types that may auto-execute.
- `allowedPaths`: path boundary; empty means no automatic implementation.
- `maxRisk`: maximum automatic risk; `high` is never auto-merged.
- `allowLogicFixes`: allow localized logic fixes with regression/break evidence.
- `maxAutoImplementationsPerCycle`: currently capped at 1.
- `maxAgentCallsPerScan` and `maxScanDurationMs`: analysis budget.
- `requireRegressionTestForLogicFix`: require Red/Break evidence for logic fixes.

`trustedVerificationCommands` is Host-level (an exact argv allowlist shared by every Project). Model-authored
commands outside this list are never executed.

RSI analysis runs in a temporary read-only Git snapshot of the Project's repository, prefers a
read-only/plan provider mode when available, and verifies that the live checkout's HEAD and status are
unchanged. A non-Git Project uses a sealed temporary directory copy instead: it needs no Git baseline or
clone, supports scheduled/manual read-only analysis, and cannot auto-execute opportunities. All scan triggers
for a Project share one persistent per-Project coordinator with mutex, cooldown, backoff, and an absolute
deadline. Coordinator state is keyed by a SHA-256 digest of the Project scope; raw host identifiers never
become filename segments.

A paused, missing, inaccessible, or unreachable Project cannot scan or approve: a scan may auto-execute a
low-risk opportunity, so both are blocked while the Project cannot be verified. Deferring, rejecting, and
purging stay available as recovery actions, and history stays readable.

Global memory is Host-level and uses `globalMemoryDir`. Empty means global memory is disabled.
`globalMemoryMode` is `off`, `read-only`, or `propose`; default `read-only`.

Deep Review defaults to every 7 days. Weekly maintenance defaults to day 0, monthly maintenance to day 1,
and daily security/dependency scanning is enabled by default (all Host-level cadences). Each schedule runs in
each Project's own timezone and persists its last-run key per Project.

## Analysis and opportunities

RSI analysis is read-only. It runs as an incremental scan after cooldown, a weekly deep Review, a daily
security/dependency scan, or a manual scan. Every run writes a report, including `no-action` and `incomplete`.

Opportunities move through `discovered → triaged → proposed → approved → executing → verifying → merged`.
Deferred, rejected, duplicate, and invalid states are retained. Creation fingerprints and de-duplicates within
the Project, so the same finding in two Projects is two opportunities. Implementation rechecks baseline SHA
and goal revision, and the Goal it creates inherits the opportunity's own Project scope.

An opportunity learns which Goal it became as soon as that Goal exists, so the outcome of the Goal can
always be synchronised back into the RSI record even when the process dies in between. The synchronisation
advances one legal stage at a time and is idempotent: a Goal that skipped a stage — merged before the
opportunity ever reached `verifying` — still leaves the opportunity in the stage its outcome describes, and
a repeated synchronisation after a restart changes nothing and writes no event. A Goal that failed, was
blocked, canceled, or rejected invalidates its opportunity. A synchronisation that cannot be applied is
recorded as `rsi.opportunity.sync.failed`; it never decides the fate of the Goal it belongs to.

The handoff from an opportunity to its Goal is continued, not restarted. A process that dies between the
link and the confirmation leaves a Goal that still waits for a confirmation, and a retry continues that
handoff instead of creating a second Goal. A Goal that already left the handoff is not confirmed again;
the opportunity only catches up with the stage its Goal is in.

The RSI screen shows the selected Project's reports, scores, evidence, decisions, memory, skill proposals,
and policy suggestions. All manual decisions require a reason and are audited as `paseo-client`. A decision on
an object owned by another Project fails as `NOT_FOUND`.

## Automatic implementation

Automatic implementation requires an enabled policy, allowed type/path, low risk, machine-verifiable acceptance
from the trusted command allowlist, evidence, budget, and a valid baseline. `propose` mode never auto-implements.
Feature opportunities never auto-execute. At most one opportunity is auto-implemented per coordinated cycle. The resulting goal receives a confirmed spec and follows the normal worktree,
verification, independent review, PR, veto-window, and fixed-SHA merge flow.

Permission requests, failed required checks, stale HEAD, budget exhaustion, path violations, and human stops
block the pipeline. RSI never lowers acceptance to pass.

## Project and global memory

Project memory stores lessons, corrections, and validated practices **per Project**. Agents propose
candidates; they do not directly rewrite active memory. Retrieval is deterministic, scope-aware,
confidence-weighted, and token-capped: a run sees only its own Project's memory plus Host-level
global memory. Prompts include memory IDs, versions, and evidence references.

Global promotion requires:

- At least 2 distinct Projects. Multiple sessions of one Project count as one source.
- At least 3 distinct dates.
- Evidence and fix references.
- No conflict with active global rules.
- No credential, email, private-path, or private-key patterns.

Conflicts are reviewed, never silently overwritten. Project memory takes precedence within its Project, but
hard safety boundaries always win.

## Maintenance and deletion

- Daily: evidence and correction candidates.
- Weekly: dedup review, stale/low-value cleanup candidates, conflict checks. No permanent deletion.
- Monthly: skill distillation and rule-upgrade proposals. Skills remain `awaiting-approval` until approved.

Users can permanently delete memory from the RSI screen, with a required reason and an explicit confirmation.
The request carries both memory ID and displayed scope. Deletion walks linked copies in either direction and
removes only copies authorized for that root: a project purge cannot delete a promoted global copy, while a
Host-level global purge may remove the project copies it was promoted from. Audit keeps only a content-free
event identifier plus the actual purged scope.

Project memory can be purged only by its owning Project. Global memory is Host-level and may be purged from any
Project. Such a purge is audited as `memoryScope: "global"` with the requesting Project scope recorded in the
compatibility field `requestedFromWorkspaceId`. This records attribution, without making the global memory
belong to that Project.

## Verification

Run `npm run verify`. On a configured Paseo host with at least two Projects, also verify: manual scan,
report persistence, per-Project opportunity dedup, low-risk auto implementation, permission blocking,
global-memory opt-out, permanent deletion, weekly idempotency, and skill approval — plus that reports,
opportunities, and project memory in Project A never appear under B, and that a paused or unavailable
Project blocks scan and approve while leaving reject, defer, and purge available. Record unavailable live
checks as `Not run`.
