# Goal agent operations

## Trust and configuration

This plugin is trusted, non-sandboxed code. It starts Paseo agents, creates worktrees, runs argv commands,
and invokes Git/GitHub CLI. Review the source before installation.

Required settings:

- `stateDir`: absolute directory for versioned JSON state. There is no hard-coded fallback.
- `repoPath`: repository path on the daemon host.
- `provider`: an installed Paseo `provider/model` value.
- `defaultBranch`: branch used as the worktree base and PR target.
- `automationMode`: `observe`, `propose`, or `auto-low-risk`.
- `nightlyTime` and `timezone`: daily report time and IANA timezone.
- `vetoWindowMinutes`: delay before automatic merge; default 60, may be 0.
- `mergeMethod`: `squash` (default), `merge`, or `rebase`.
- `rsiCooldownMinutes`: default 60; successful merges always wait at least one hour.

Operational settings are stored under `stateDir/projects/`. A fresh installation can enter `stateDir` and
`repoPath` in the settings screen; saving bootstraps the store and scheduler. Later `stateDir` changes require
the plugin settings CLI and reload. Settings saves use a revision and reject stale edits.

## Goal flow

1. Create a goal. It enters `clarifying`; a background Paseo agent reads project rules and returns questions
   or a structured proposal.
2. Answer questions. A proposal enters `awaiting-confirmation`; no implementation worktree exists yet.
3. Confirm the structured specification. This pins a SHA-256 spec hash and revision.
4. The scheduler creates an isolated `goal/<goalId>` worktree, plans, implements, and commits.
5. Objective gates run against the committed HEAD. Required failures and `Not run` results stop delivery.
6. A separate background agent reviews the same HEAD. Only `PASS` at the start of its response is accepted.
7. The branch is pushed, a PR is opened, and CI is checked. `propose` mode waits for a person;
   `auto-low-risk` also requires the veto window to end.
8. Merge uses `gh pr merge --match-head-commit <reviewedSha>`, then confirms the remote merge SHA.

Pause, resume, cancel, and risk decisions are available in the console. Permission requests block the goal
and produce an audit notification; the plugin never answers them. After handling the request in Paseo,
approve the blocked goal to re-wait the same Agent and continue verification.

## Questionnaire alignment

The clarification Agent returns the complete questionnaire in one response. The server rejects missing
first-principles rationale, option comparisons, recommendation reasons, invalid recommended options, and
duplicate IDs. Choice questions have at least two options; text questions also show two illustrative options
and require a custom answer. Recommended options are prefilled, but the user can select alternatives or skip
optional questions.

Submitting the questionnaire validates every answer and makes one Agent call with the original goal,
questionnaire and all answers. `Save questionnaire draft` persists answers without invoking the Agent.
The resulting understanding opens in an editable confirmation view covering the restatement, assumptions,
acceptance criteria, non-goals, constraints, paths and approval triggers. Only `Confirm and start` persists
the edited spec and pins its hash. `Understanding is incorrect` returns to the existing questionnaire for
another explicit submission; it does not generate a new questionnaire automatically.

## Risk rules

Authentication, permissions, payments, migrations, production configuration, `.env`, credentials, private
keys, and specification-level manual triggers are high risk. Forbidden paths are rejected before commit.
High-risk changes never auto-merge. `observe` creates no code changes; `propose` never auto-merges.

## RSI and nightly learning

A successful merge starts a persisted one-hour cooldown. A scan with no evidence-backed improvement records
`no-action` and waits one hour. Failures back off exponentially to a six-hour cap. Paused projects keep their
timestamps but do not start work. RSI candidates require evidence and enter the normal confirmation flow.

Nightly reports use the configured IANA timezone and are idempotent per project/local date. Overlapping runs
share one in-process generation, and a persistent date claim plus idempotent lesson/promotion keys allows safe
regeneration after a crash. Lessons count distinct dates only. Three distinct dates create a rule-update
proposal in `awaiting-confirmation`; the plugin does not directly rewrite hard rules. The built-in nightly
generator summarizes audited events and records positive outcomes without inventing model findings.

## Recovery

On initialization the plugin migrates legacy state without deleting source files, reconciles effects, then
starts the scheduler. State writes use a same-directory temporary file, `fsync`, and atomic rename. Corrupt
JSON raises `STATE_CORRUPT` and is preserved; the plugin never silently resets it.

- `pending`/`unknown` push: compare the remote branch SHA.
- `pending`/`unknown` PR: check whether the PR exists.
- `pending`/`unknown` merge: check PR state and confirm the merged SHA.
- Confirmed effects are never replayed.
- An effect that cannot be reconciled blocks its goal and records an audit event.

Expired execution leases become `unknown` and are reconciled before new work. If a permission request or
external failure blocks a goal, resolve it in Paseo or inspect the effect, then use the console's risk
approval with a reason.

## Logs and sensitive data

State and command output redact token, secret, password, authorization, cookie, and private-key patterns.
Command output is capped at 1 MB and times out after five minutes by default. Do not put credentials in goal
text, approval reasons, or repository files. Paseo daemon logs may still contain provider output; restrict
host access accordingly.

See also [rsi-memory-operations.md](rsi-memory-operations.md) for project analysis, opportunity decisions,
automatic implementation boundaries, and project/global memory operations.

## Acceptance checklist

```bash
npm run verify
paseo plugin ls goal-agent
paseo plugin reload goal-agent
paseo plugin ls goal-agent
paseo plugin logs goal-agent
```

Expected: all tests and type checks pass; plugin status is `running`; no load errors. On a configured host,
also verify: an unconfirmed goal cannot run; a failed required gate creates no PR; a permission request
blocks; a stale HEAD cannot merge; restart preserves RSI cooldown; a repeated nightly date returns the same
report; desktop, narrow-window, and dark-theme console layouts remain operable.

If the Paseo CLI or configured host is unavailable, record these checks as **Not run** with the reason.
