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

RSI analysis runs in a temporary read-only Git snapshot of the Project's repository, requires an
advertised read-only mode or a recognized read-only plan mode, and verifies that the live checkout's HEAD and status are
unchanged. A non-Git Project uses a sealed temporary directory copy instead: it needs no Git baseline or
clone, supports scheduled/manual read-only analysis, and cannot auto-execute opportunities. All scan triggers
for a Project share one persistent per-Project coordinator with mutex, cooldown, backoff, and an absolute
deadline. Coordinator state is keyed by a SHA-256 digest of the Project scope; raw host identifiers never
become filename segments.

Analysis does not use the profile's implementation options or tool preapprovals. If the provider exposes
no eligible mode, the scan records the missing capability. Choose a Paseo provider that supports a read-only
mode for that Project.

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
security/dependency scan, or a manual scan. Every run writes a report, including when no opportunity
qualifies. Full scans cover security, performance, logic, goal progress, features, architecture, and
dependencies. Each scheduled dimension reports its status, including failures and budget skips. When the
agent-call budget cannot cover every dimension, the next scan attempts the least recently tried dimensions
first. A complete provider failure uses the project's retry backoff. An incomplete report retains its
findings for review.

Git scans pin each dimension to the recorded base commit. Incremental scans reference the last complete
project-wide scan, and each dimension receives recent outcomes from its own project.

Opportunities move through `discovered → triaged → proposed → approved → executing → verifying → merged`.
Deferred, rejected, duplicate, and invalid states are retained. Creation fingerprints and de-duplicates within
the Project and dimension, so the same finding in two Projects is two opportunities. Fresh evidence for a
known finding updates open proposals and preserves deferrals. Approval checks the current Git baseline,
referenced Goal version, and same-project dependencies. Execution checks those inputs again before a
queued Goal starts. Observe mode and non-Git projects can collect proposals for review.

An approved opportunity reserves a stable Goal ID before the Goal is created, so retrying an interrupted
handoff or submitting an approval concurrently uses the same Goal. A later scan can continue a valid
handoff and releases a stale reservation that has no Goal. Once the Goal exists, stop the work from its Goal.
The synchronisation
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
from the trusted command allowlist, evidence, a complete scan, and a valid baseline. Every required
executable check must be trusted, including required Red, Break, and real-use checks. Feature opportunities
require human approval. A coordinated scan can approve one eligible opportunity automatically and still
propose the remaining findings. The resulting Goal receives a confirmed spec and follows the normal worktree,
verification, independent review, PR, veto-window, and fixed-SHA merge flow.

Automatic work rechecks the current Project policy just before it starts. Required RSI Red and Break
checks run the same trusted command against the recorded baseline and the fix. The baseline must exit with
the configured nonzero `baselineExpectedExitCode` and produce `baselineExpectedOutput`. The fix must exit zero.

Permission requests, failed required checks, stale HEAD, budget exhaustion, path violations, and human stops
block the pipeline. RSI never lowers acceptance to pass.

## Project and global memory

Project memory stores lessons, corrections, and validated practices **per Project**. Agents propose
candidates; they do not directly rewrite active memory. Retrieval is deterministic, scope-aware,
confidence-weighted, and token-capped: a run sees only its own Project's memory plus Host-level
global memory. Prompts include memory IDs, versions, and evidence references. Run-based memory records
verified merge outcomes or failed required checks on the recorded commit. A run contributes evidence once,
even if its outcome is processed more than once.

Global promotion requires:

- At least 2 distinct Projects. Multiple sessions of one Project count as one source.
- At least 3 distinct dates.
- Evidence and fix references.
- No conflict with active global rules.
- No credential, email, private-path, or private-key patterns.

Conflicts are reviewed, never silently overwritten. Project memory takes precedence within its Project, but
hard safety boundaries always win.

## Review, retrieval, and feedback

The typed host RPC `goal-agent.knowledge.memory.decision` accepts `workspaceId`, `memoryId`,
`expectedVersion`, `decision` (`activate` or `deprecate`), and a nonempty `reason`. Review the
candidate's rule and provenance before activating it. Activation requires an available, active Project,
a candidate with evidence references, and confidence of at least 0.6. A stale version fails; reload
before retrying. Deprecation remains available during pause or an outage. Global promotion retains
its separate cross-Project requirements.

`goal-agent.knowledge.search` accepts the Project scope plus optional `taskType`, `paths`,
`technologies`, `keywords`, and `maxTokens`. It returns selected memory versions, scores, ranking
reasons, and the formatted context. The default budget is 2000 estimated tokens and the RPC ceiling
is 8000. Search is read-only and never counts as execution usage.

Execution supplies goal text and paths to retrieval. Preparing context is read-only; usage is
confirmed after an agent is created with that context. Run provenance stores reference triples
(`memoryId`, `scope`, `version`), while a Project-owned usage ledger records subsequent verification
outcomes against the run's HEAD and active evidence. Repeating a confirmed selection after restart does not
count the same version twice. Global usage is recorded locally without rewriting Host-level global
memory. Passing verification is an observed association, not proof that a memory caused improvement;
it does not automatically activate or promote a rule.

`goal-agent.goal.delivery` accepts `workspaceId` and `goalId`. Its read-only report shows the
latest run, requirement revision/hash, acceptance results, independent review, and recorded external
effects. Missing or stale evidence stays explicit. Deployment and operational validation are
`not_run` because the current pipeline has no deployment or production monitoring adapter.
The report supplements the execution gates; it never grants merge permission.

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
