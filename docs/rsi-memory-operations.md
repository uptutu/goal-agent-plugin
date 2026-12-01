# RSI and memory operations

## Configuration

RSI is disabled by default. Configure `rsiPolicy` in Paseo host settings before enabling automatic implementation:

- `enabled`: master switch for automatic implementation.
- `allowedOpportunityTypes`: opportunity types that may auto-execute.
- `allowedPaths`: path boundary; empty means no automatic implementation.
- `maxRisk`: maximum automatic risk; `high` is never auto-merged.
- `allowLogicFixes`: allow localized logic fixes with regression/break evidence.
- `maxAutoImplementationsPerCycle`: currently capped at 1.
- `maxAgentCallsPerScan` and `maxScanDurationMs`: analysis budget.
- `requireRegressionTestForLogicFix`: require Red/Break evidence for logic fixes.
- `trustedVerificationCommands`: exact argv allowlist. Model-authored commands outside this list are never executed.

RSI analysis runs in a temporary read-only Git snapshot, prefers a read-only/plan provider mode when available,
and verifies that the live checkout's HEAD and status are unchanged. All scan triggers share one persistent
per-project coordinator with mutex, cooldown, backoff, and an absolute deadline.

Global memory uses `globalMemoryDir`. Empty means global memory is disabled. `globalMemoryMode` is `off`,
`read-only`, or `propose`; default `read-only`.

Deep Review defaults to every 7 days. Weekly maintenance defaults to day 0, monthly maintenance to day 1,
and daily security/dependency scanning is enabled by default. All schedules use the project timezone and
persist their last-run keys.

## Analysis and opportunities

RSI analysis is read-only. It runs as an incremental scan after cooldown, a weekly deep Review, a daily
security/dependency scan, or a manual scan. Every run writes a report, including `no-action` and `incomplete`.

Opportunities move through `discovered → triaged → proposed → approved → executing → verifying → merged`.
Deferred, rejected, duplicate, and invalid states are retained. Creation performs project-local dedup before
writing. Implementation rechecks baseline SHA and goal revision.

The RSI screen shows reports, scores, evidence, decisions, memory, skill proposals, and policy suggestions.
All manual decisions require a reason and are audited as `paseo-client`.

## Automatic implementation

Automatic implementation requires an enabled policy, allowed type/path, low risk, machine-verifiable acceptance
from the trusted command allowlist, evidence, budget, and a valid baseline. `propose` mode never auto-implements.
Feature opportunities never auto-execute. At most one opportunity is auto-implemented per coordinated cycle. The resulting goal receives a confirmed spec and follows the normal worktree,
verification, independent review, PR, veto-window, and fixed-SHA merge flow.

Permission requests, failed required checks, stale HEAD, budget exhaustion, path violations, and human stops
block the pipeline. RSI never lowers acceptance to pass.

## Project and global memory

Project memory stores lessons, corrections, and validated practices. Agents propose candidates; they do not
directly rewrite active memory. Retrieval is deterministic, scope-aware, confidence-weighted, and token-capped.
Prompts include memory IDs, versions, and evidence references.

Global promotion requires:

- At least 2 projects.
- At least 3 distinct dates.
- Evidence and fix references.
- No conflict with active global rules.
- No credential, email, private-path, or private-key patterns.

Conflicts are reviewed, never silently overwritten. Project memory takes precedence within its scope, but
hard safety boundaries always win.

## Maintenance and deletion

- Daily: evidence and correction candidates.
- Weekly: dedup review, stale/low-value cleanup candidates, conflict checks. No permanent deletion.
- Monthly: skill distillation and rule-upgrade proposals. Skills remain `awaiting-approval` until approved.

Users can permanently delete memory from the RSI screen. Deletion removes content, versions, candidates,
indexes, and global copies. Audit keeps only a content-free event identifier.

## Verification

Run `npm run verify`. On a configured Paseo host, also verify manual scan, report persistence, opportunity
dedup, low-risk auto implementation, permission blocking, global-memory opt-out, permanent deletion, weekly
idempotency, and skill approval. Record unavailable live checks as `Not run`.
