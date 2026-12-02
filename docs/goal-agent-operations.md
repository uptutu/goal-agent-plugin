# Goal agent operations

## Trust and configuration

This plugin is trusted, non-sandboxed code. It starts Paseo agents, creates worktrees, runs argv commands,
and invokes Git/GitHub CLI. Review the source before installation.

### Workspace selection

A **Paseo Workspace** is the project boundary. Goals, RSI, project memory, nightly reports, lessons, and
automation policy belong to the Workspace selected in the console's picker and never mix between Workspaces.

Do not configure a repository path. Workspace identity, directory, and base branch are resolved from Paseo
through `paseo.workspaces`; the client cannot inject a repository path. Two Paseo Worktrees over the same
repository are two independent Workspaces with their own Goals and RSI.

Selecting a Workspace validates it through Paseo and creates its configuration from the Host defaults on first
bind. Background Workspaces are rejected. Until a Workspace is selected the scoped screens have no history to
show; the sidebar badge remains a separate Host-level aggregate.

### Host settings

Host settings are Host-wide and apply to the plugin, not to one project:

- `stateDir`: absolute directory for versioned JSON state. There is no hard-coded fallback and it is the only
  setting required before first use. This value is native-authoritative: set it through Paseo's native settings
  or `paseo plugin settings`. The Goal agent Host form displays it read-only and cannot persist a move; changes
  require a daemon restart/plugin reload.
- `defaultBranch`: fallback base branch when Paseo reports none for a Workspace.
- `globalMemoryDir` and `globalMemoryMode`: Host-level cross-Workspace memory; empty directory disables it.
- `deepReviewIntervalDays`, `weeklyMaintenanceDay`, `monthlyMaintenanceDay`, `dailySecurityScan`: cadences.
- `trustedVerificationCommands`: exact argv allowlist. Model-authored commands outside it are never executed.
- `workspaceDefaults`: the policy a newly bound Workspace starts from — the Workspace fields below. Editing it
  never changes an already-bound Workspace.

### Workspace settings

Per-Workspace policy, edited in the Workspace section of the settings screen:

- `provider`: an installed Paseo `provider/model` value.
- `verificationProfile`: verification profile name.
- `automationMode`: `observe`, `propose`, or `auto-low-risk`.
- `nightlyTime` and `timezone`: daily report time and IANA timezone.
- `vetoWindowMinutes`: delay before automatic merge; default 60, may be 0.
- `mergeMethod`: `squash` (default), `merge`, or `rebase`.
- `rsiCooldownMinutes`: default 60; successful merges always wait at least one hour.
- `rsiPolicy`: automatic-implementation policy (see [rsi-memory-operations.md](rsi-memory-operations.md)).
- `paused`: pause this Workspace. Paused Workspaces start no new work; history stays readable.

The repository path, Paseo project, and base branch are shown read-only: they are Paseo's, not yours to set.

Workspace configurations are stored under `stateDir/workspace-configs/`, keyed by a SHA-256 digest of the
Workspace ID, because Workspace IDs are opaque and may be path-like. Both settings surfaces use an optimistic
revision and reject stale edits.

### Archive, directory loss, and Paseo outage

A Workspace that is paused, archived, removed from Paseo, has lost its directory, or cannot be reached starts
no new Goal, scan, or execution. Its stored history stays readable, and the console shows why work is blocked.
Runs already in flight keep their execution Worktree for recovery and audit. Restoring the Workspace makes its
existing state usable again with no rebuild. A non-Git Workspace can hold Goal drafts and scheduled/manual
read-only RSI analysis, but never enters code execution or auto-implementation.

## Goal flow

0. Select a Workspace. Creation targets a bound, active, unpaused Workspace; the clarification agent runs with
   that Workspace's directory as its cwd and that Workspace's provider.
1. Create a goal. It enters `clarifying`; a background Paseo agent reads project rules and returns questions
   or a structured proposal.
2. Answer questions. A proposal enters `awaiting-confirmation`; no implementation worktree exists yet.
3. Confirm the structured specification. This pins a SHA-256 spec hash and revision.
4. The scheduler creates an isolated `goal/<goalId>` worktree from the Workspace's base branch, plans,
   implements, and commits. The run records `ownerWorkspaceId` (the managing Workspace) alongside the
   ephemeral execution Worktree, so the two Workspace concepts never blur. The management Workspace directory
   is never modified directly.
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

A successful merge starts a persisted one-hour cooldown for that Workspace. A scan with no evidence-backed
improvement records `no-action` and waits one hour. Failures back off exponentially to a six-hour cap. Paused
Workspaces keep their timestamps but do not start work. RSI candidates require evidence and enter the normal
confirmation flow. Each Workspace has its own coordinator, cooldown, and backoff; execution across Workspaces
stays globally serial so repositories, ports, databases, and verification environments cannot collide.

Nightly reports use each Workspace's own IANA timezone and are idempotent per Workspace and local date.
Overlapping runs share one in-process generation, and a persistent date claim plus idempotent lesson/promotion
keys allows safe regeneration after a crash. Lessons are merged only within the Workspace that produced them,
and count distinct dates only. Three distinct dates create a rule-update proposal in `awaiting-confirmation`
owned by that Workspace; the plugin does not directly rewrite hard rules. The built-in nightly generator
summarizes that Workspace's audited events and records positive outcomes without inventing model findings.

## Workspace migration

Upgrading from a single-project install converts legacy project-scoped records to Workspace-owned ones. The
migration runs on every boot and is safe to repeat.

- **Backup first.** Before the first record write, `stateDir` is copied to a sibling
  `<name>-backup-<timestamp>` directory, so every mapping is reversible. A run that changes nothing takes no
  new backup and retains the last non-null `backupDir` in the journal.
- **Journaled.** `stateDir/meta/workspace-migration.json` records the mapping, the ambiguous candidates, the
  re-keyed files, the conflicts, the backup path, and a revision over the mapping state. Automatic mappings
  are persisted once applied and remain sticky when Paseo directories change.
- **Idempotent.** Only records whose value would actually change are written; a rerun reports zero changes.
- **Never guesses.** A legacy project is mapped only when **exactly one** Paseo Workspace's directory equals
  its `repoPath` by exact path. Zero matches, several matches, or a Workspace another legacy project already
  owns all stay unmapped, and those records stay legacy and read-only.
- **One owner per Workspace.** A Workspace can own at most one legacy project; merging two legacy histories
  would collide on every Workspace-derived filename key.

### Manual mapping

The console shows a banner listing every legacy project the migration refused to guess, with a picker for its
Workspace. There is deliberately no "map automatically" action. A target Workspace must already have been
selected once (binding is the proof Paseo resolved it), and the journal revision you saw is sent with the
decision, so a concurrent migration invalidates it instead of silently re-owning records. Operator mappings
are sticky: a later automatic rerun never overrides them.

Ownerless Legacy Goals, RSI records, project memories, proposals, and approvals are never assigned by guessing.
The same banner lists their `id`, `title`, `status`, and `kind` as read-only summaries; they remain untouched
on disk until an explicit mapping gives them an owner.

A mapping cannot be reassigned, because the records have already moved. Recovery is the backup directory:
stop the plugin, restore the pre-migration `stateDir`, and confirm no `pending` or `unknown` effects remain
before rolling back.

Legacy `ProjectConfig` records in `stateDir/projects/` are **read only** by the migration, for each legacy
owner's `repoPath`. Nothing writes them any more and they are never deleted. Keep them until every record is
mapped.

### Known limitations

- A Workspace held by a manually mapped owner whose records were later deleted stays held; releasing it means
  editing `journal.manual` by hand.
- If a migrated filename was already occupied, the record is preserved on its legacy key with its owner
  backfilled (so it still appears in the scoped read) and listed in `journal.conflicts`. Nothing re-keys it
  later and the console has no conflict view.
- `nightly-locks` written before the fix carry no Workspace owner; they are correctly ignored by the
  migration but never gain one.
- An install whose legacy projects were auto-mapped before the one-owner rule keeps that mapping, while a
  fresh migration of the same directory would refuse it. Two installs with identical state can therefore
  disagree depending on when they first migrated.

## Recovery

On initialization the plugin migrates legacy state without deleting source files, runs the Workspace
migration, reconciles effects, then starts the scheduler. A migration failure (most often an unreachable
Paseo) is audited and does not wedge boot: records stay legacy and read-only. State writes use a
same-directory temporary file, `fsync`, and atomic rename. Corrupt JSON raises `STATE_CORRUPT` and is
preserved; the plugin never silently resets it.

Effects are reconciled in the repository of the Workspace that owns their Goal. A Goal with no explicit
Workspace owner stays ownerless and read-only: recovery neither reconciles it against a guessed repository
nor changes its Goal, effect, lock, or cooldown state. Mapping the Goal is the only way to make it runtime-owned.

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

Expected: all tests and type checks pass; plugin status is `running`; no load errors.

On a configured host with at least two Paseo Workspaces, also verify:

**Workspace isolation**

- Select Workspace A, then B: Goals, RSI reports, memory, and settings do not mix between them.
- Create and confirm a Goal in A; its execution Worktree metadata records `ownerWorkspaceId = A`.
- Run an RSI scan in A; the resulting reports and opportunities belong only to A.
- A Goal, opportunity, memory, skill, or policy ID from B is not reachable or mutable while A is selected.
- Two Paseo Worktrees over the same repository behave as independent Workspaces.

**Archive, outage, and restore**

- Archive A: its history remains readable and no new Goal, scan, or execution starts.
- Restore A: its existing state is usable again with no rebuild.
- With Paseo unreachable, a scoped read still returns locally stored history and new work stays blocked.

**Migration**

- A legacy install's one exact directory match is mapped automatically, and the backup directory exists.
- An ambiguous or unmatched legacy project appears in the mapping banner and is not auto-mapped.
- Mapping it from the banner backfills its records; rerunning the migration reports no further changes.

**Gates and recovery (unchanged)**

- An unconfirmed goal cannot run; a failed required gate creates no PR; a permission request blocks;
  a stale HEAD cannot merge; restart preserves RSI cooldown and reconciles a pending or unknown effect;
  a repeated nightly date returns the same report.

**Layout**

- Desktop, narrow-window, and dark-theme console layouts remain operable, including the Workspace picker,
  the no-Workspace-selected state, and the mapping banner.

If the Paseo CLI or configured host is unavailable, record each check as **Not run** with the reason.
