# Goal agent operations

## Trust and configuration

This plugin is trusted, non-sandboxed code. It starts Paseo agents, creates worktrees, runs argv commands,
and invokes Git/GitHub CLI. Review the source before installation.

### First run: set the state directory

The plugin has no default state directory, so a fresh install starts with nothing to show. The console shows a
first-run card with a suggested path (`<Paseo home>/goal-agent-state`) and a field to confirm it. Saving it writes
the native settings document, and the plugin boots with the new value on the next call: no reload, no daemon
restart. The same value can be set in Paseo's own settings (Settings → Plugins → goal-agent).

Until the state directory exists, every Project-scoped read fails with `STATE_DIR_REQUIRED`. That failure is
returned to the client, not written to the plugin log, so an empty console is the symptom rather than a log line.

A first run recovers on its own: the next RPC boots again, reads the new native value, and serves Projects
without a reload. Moving the state directory later is not automatic — the plugin keeps serving the directory it
booted with until it is reloaded, and the old files stay where they are.

### Project selection

A **Paseo Project** is the management boundary. Goals, RSI, project memory, nightly reports, lessons, and
automation policy belong to the selected Project and are shared by its sessions. The temporary Paseo Workspace
created for an execution remains run context only; its `workspaceId` is preserved on the run record.

The Project ID, display name, root directory, and kind come from `paseo.projects.list`. The client sends only the
opaque Project scope. A Project stays selectable when all its sessions are archiving or when session counting
fails; an inaccessible Project root or missing Project blocks new work while preserving local history.

The first Project binding uses Host defaults and the Project root from Paseo. It prefers the configured
default branch when that branch exists, then the repository's `origin` default, `main`/`master`, or a sole local
branch. It never guesses between ambiguous branches. A historical missing binding can be repaired only before
execution has claimed it and before any run or checkpoint records execution work. Claiming and repairing use
the same configuration CAS, so a concurrent repair cannot change a baseline that execution has already claimed.
Each new run also records its delivery branch for recovery. Session directories and an arbitrary session's
current branch never become a Project's repository path or execution baseline.

### Host settings

Host settings are Host-wide and apply to the plugin, not to one project:

- `stateDir`: absolute directory for versioned JSON state. There is no hard-coded fallback and it is the only
  setting required before first use. This value is native-authoritative: set it through Paseo's native settings
  (Settings → Plugins → goal-agent). Paseo 0.17.6 has no `paseo plugin settings` command. The Goal agent Host
  form displays it read-only and cannot persist a move; a move takes effect after a plugin reload.
- `defaultBranch`: trusted baseline branch for new Project bindings.
- `globalMemoryDir` and `globalMemoryMode`: Host-level cross-Project memory; empty directory disables it.
- `deepReviewIntervalDays`, `weeklyMaintenanceDay`, `monthlyMaintenanceDay`, `dailySecurityScan`: cadences.
- `trustedVerificationCommands`: exact argv allowlist. Model-authored commands outside it are never executed.
- `workspaceDefaults`: the policy a newly bound Project starts from — the Project fields below. Editing it
  never changes an already-bound Project.

### Project settings

Per-Project policy, edited in the Project section of the settings screen:

- `provider`: a selectable Paseo `provider/model` value, or `automatic` to use a configured Paseo
  agent profile or the catalog's unique default model. New Goals can override this choice. A saved
  provider/model that is no longer available stays visible and must be changed explicitly; the
  plugin never silently switches providers.
- `verificationProfile`: verification profile name.
- `automationMode`: `observe`, `propose`, or `auto-low-risk`.
- `nightlyTime` and `timezone`: daily report time and IANA timezone.
- `vetoWindowMinutes`: delay before automatic merge; default 60, may be 0.
- `mergeMethod`: `squash` (default), `merge`, or `rebase`.
- `rsiCooldownMinutes`: default 60; successful merges always wait at least one hour.
- `rsiPolicy`: automatic-implementation policy (see [rsi-memory-operations.md](rsi-memory-operations.md)).
- `paused`: pause this Project. Paused Projects start no new work; history stays readable.

The repository path, Paseo Project ID, and base branch are shown read-only and come from trusted Host/Project
state. Saving Project settings with automation unpaused resolves a migrated policy conflict after reviewing
and selecting the intended settings.

Project configurations are stored under `stateDir/project-configs/`, keyed by a SHA-256 digest of the Project
scope. Both settings surfaces use an optimistic revision and reject stale edits.

Provider and model choices come from Paseo's ready, enabled provider catalog. Clarification,
planning, execution, RSI review, and independent review validate their selected model before
creating agents. Clarification-blocked Goals can retry with another available provider/model while
keeping their questionnaire answers. `automatic` follows the configured Paseo agent profile and
launches it with the profile's mode, thinking option, and provider options; while a provider is
still loading, the plugin waits instead of handing the work to another ready model, and profiles
that disagree about the launch settings of the same model are refused rather than resolved by
chance. A Project in `observe` mode launches no agent, so its Goals are stored as drafts without a
provider check.

### Archive, directory loss, and Paseo outage

A Project that is paused, removed from Paseo, has lost its directory, or cannot be reached starts
no new Goal, scan, or execution. Its stored history stays readable, and the console shows why work is blocked.
Runs already in flight keep their execution Worktree for recovery and audit. Restoring the Project makes its
existing state usable again with no rebuild. A non-Git Project can hold Goal drafts and scheduled/manual
read-only RSI analysis, but never enters code execution or auto-implementation.

## Goal flow

0. Select a Project. Creation targets a bound, active, unpaused Project; the clarification agent runs with
   the Project root as its cwd and that Project's provider.
   The console also inspects `AGENTS.md`, `LESSONS.md`, `docs/code-standards.md` and the local
   `main`/`dev` branches. **Initialize project workflow** creates a maintenance Goal to complete the
   workflow files, the optional `CLAUDE.md` import bridge and the missing branches. Confirm that Goal
   before execution. Reading project status or starting an ordinary Goal does not create branches.
   The initialization preserves existing files and branch tips and derives rules from repository
   evidence. The routing document records `main` as the stable branch, `dev` as the development
   branch, and `goal/<goalId>` as the isolated execution branch, together with the Project's actual
   delivery baseline. The lessons watermark names the base HEAD.
   Missing local branches use their existing `origin` counterpart when available; otherwise `main`
   starts from the trusted Project baseline and `dev` from `main`. Initialization does not switch the
   checkout, move existing branches, stage files, commit or push. It does not change an existing
   execution baseline. The run's lifecycle and Project pause state are checked before each ref write
   and before worktree creation. A repository without any commits needs an authorized initial commit first.
   Missing branches can be initialized even when all workflow files already exist. The initialization
   persists a pending review intent before changing refs. Retries use its saved target SHAs even if
   remote-tracking refs advance, and conflicting local refs are preserved and reported.
   The host appends an idempotent receipt with
   the before/after refs, frozen baseline and initial worktree SHA to the routing file in the isolated
   worktree, so a branch-only initialization still has a commit to review. Existing decisions and receipts
   are preserved. Normal implementation waits until the workflow files are readable, both local branches
   exist and the exact initialization receipt has passed independent review. A failed or interrupted review
   stays pending; continue or recover its existing Goal rather than creating a competing initialization.
   A previously confirmed file-only initialization Goal retains its scope;
   confirm a new branch-and-file initialization Goal to authorize branch creation.
   Directories, symlinks and unreadable workflow files require manual repair and are never overwritten.
1. Create a goal. It enters `clarifying`; a background Paseo agent reads project rules and returns questions
   or a structured proposal.
2. Answer questions. A proposal enters `awaiting-confirmation`; no implementation worktree exists yet.
3. Confirm the structured specification. This pins a SHA-256 spec hash and revision.
4. The scheduler creates an isolated `goal/<goalId>` worktree from the Project's configured base branch,
   plans, implements, and commits. The run records `ownerWorkspaceId` (the managing Project scope) alongside
   `workspaceId` (the actual execution Workspace). The Project root is never modified directly. The delivery
   collects everything the implementation left in that worktree — commits the agent made itself, staged and
   unstaged edits, deletions and new files — into one commit, and checks the path boundaries against the final
   diff. Before either execution agent starts, the worktree gets a Git author name derived from the selected
   `provider/model` and a matching `@localhost` email in a managed identity file under that worktree's
   Git directory. The file is written atomically, then included through an exact `includeIf.gitdir`
   rule in the repository's local config. This avoids enabling Git's shared `extensions.worktreeConfig`
   setting, so existing worktree configs remain inactive and the identity applies only to the execution
   worktree. A managed identity file can be updated on retry. A worktree
   that is already clean is delivered as it is: no empty commit is written.
5. Objective, Red, Break and real-use criteria may specify a trusted argv and expected exit code.
   Every required artifact must be a file inside the execution worktree. A required failure or
   `not_run` result stops delivery.
6. A separate background agent receives the confirmed specification, acceptance criteria, base commit
   and implementation commit. It returns an overall verdict and evidence keyed by the IDs of the
   explicit independent-review criteria. Acceptance and review evidence refer to the same commit.
7. The branch is pushed, a PR is opened, and CI is checked. `propose` mode waits for a person;
   `auto-low-risk` also requires the veto window to end. Checks that are still queued leave the pull request
   open and the Goal retryable; only a check that really failed fails the Goal, and a `gh` that cannot answer
   counts as queued, never as a pass. A Goal whose record lost its veto deadline gets a full window back,
   counted from the moment the loss is noticed, so a missing deadline delays a merge and never allows an early
   one.
8. GitHub merge uses `gh pr merge --match-head-commit <reviewedSha>` and confirms the remote merge SHA. Delivery
   pushes the reviewed commit and stops if the worktree moved after review. A self-hosted Gitea repository uses its HTTPS API when the Paseo
   daemon sets `GOAL_AGENT_GITEA_ORIGIN` to the exact HTTPS origin, for example `https://git.example.org`.
   The Git credential helper must work in the daemon's environment and supply a credential that can push to
   the repository and use its pull requests. For a systemd service, set `HOME` to the service account's home
   if the credential helper is configured there. The plugin checks the configured Gitea origin, repository
   and permissions before pushing. Gitea checks use the reviewed commit's combined status, and a missing
   result leaves the PR pending. A maintainer merges Gitea PRs. The plugin reads the merge receipt and
   confirms the expected repository, source branch, base branch and reviewed commit before marking the Goal merged.

Pause, resume, cancel, and risk decisions are available in the console. Permission requests block the goal
and produce an audit notification; the plugin never answers them. After handling the request in Paseo,
approve the blocked goal to re-wait the same Agent and continue verification.

### Background clarification

Clarification is **accepted and then continued in the background**. The host's plugin RPC budget is 30
seconds and a model round trip is far longer than that, so an RPC never waits for the model.

- The RPC answers as soon as the run is claimed: the Goal record is persisted with the phase
  `generating` (first clarification) or `understanding` (questionnaire submitted), and the answer
  carries that state. The console polls every 15 seconds and shows the result when it lands.
- The claim is atomic. A Goal that is already clarifying refuses a second submission with
  `GOAL_CHANGED`, so one Goal never launches two agents.
- The background run commits its result against the run's own request id. A canceled, rejected or
  re-clarified Goal is never overwritten by a late answer, and a newer run always wins.
- A real failure blocks the Goal with a reason and leaves the phase `blocked`, so it can be retried
  with another agent and model while keeping its questionnaire answers. The plugin log carries one
  line with the Goal id, the provider, the phase and the redacted error.
- A clarification interrupted by a plugin restart is blocked on the next boot with the reason that it
  was interrupted. The saved answers are kept.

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

## Goal titles

The title of a Goal is what a person reads in the console, so it is short and it is never a raw
identifier.

- A clarified Goal carries a **semantic summary**: at most 35 Unicode characters, in the user's own
  language, produced by the clarification agent in the same response as the proposal. It names the
  outcome and carries no filler.
- Every displayed title is capped at 35 characters, whitespace is collapsed, and a shortened title
  ends with an ellipsis. The cut is Unicode-safe: a surrogate pair or an emoji sequence is never
  split in half.
- A record without a summary falls back to the specification title, then the pending specification,
  then the restatement, then the original request, and only then to a short id. An old record keeps
  reading correctly.
- The original request, the restatement and the specification are stored unchanged. The display cap
  never writes back into them.
- When the user edits the title in the confirmation view, the summary follows the edited title, so an
  older summary cannot keep describing a Goal the user renamed.
- The full Goal id stays visible where a technical locator is needed; next to a title it is shortened
  to its first eight hex characters so a uuid cannot cover the summary.

## Risk rules

Authentication, permissions, payments, migrations, production configuration, `.env`, credentials, private
keys, and specification-level manual triggers are high risk. Forbidden paths are rejected before commit.
High-risk changes never auto-merge. `observe` creates no code changes; `propose` never auto-merges.

## RSI and nightly learning

A successful merge starts a persisted one-hour cooldown for that Project. A scan with no evidence-backed
improvement records `no-action` and waits one hour. Failures back off exponentially to a six-hour cap. Paused
Projects keep their timestamps but do not start work. RSI candidates require evidence and enter the normal
confirmation flow. Each Project has its own coordinator, cooldown, and backoff; execution across Projects
stays globally serial so repositories, ports, databases, and verification environments cannot collide.

Nightly reports use each Project's own IANA timezone and are idempotent per Project and local date.
Overlapping runs share one in-process generation, and a persistent date claim plus idempotent lesson/promotion
keys allows safe regeneration after a crash. Lessons are merged only within the Project that produced them,
and count distinct dates only. Three distinct dates create a rule-update proposal in `awaiting-confirmation`
owned by that Project; the plugin does not directly rewrite hard rules. The built-in nightly generator
summarizes that Project's audited events and records positive outcomes without inventing model findings.

## Project scope migration

Boot first maps ownerless legacy records to a Paseo Project by exact match against the host Project root, then
moves records owned by older Paseo Workspaces into the corresponding Project scope. Run context fields such as
`runs.workspaceId` remain the actual execution Workspace. Both passes run on every boot and are safe to repeat.

- **Backup and journal.** Each writing pass copies `stateDir` before mutation and writes a prepared journal with
  the backup path before changing records. When `globalMemoryDir` is separate, changed global-memory provenance
  is backed up there too; its backup path is recorded in `meta/project-scope-migration-global-backup.json`.
- **Crash recovery.** A filesystem lock serializes migrations across plugin instances and processes. A dead
  process's lock can be reclaimed. If a process stops mid-pass, the next boot uses the retained backup and
  journal, repeats only unfinished changes, commits the final report, and clears the pending marker.
- **Idempotent and collision-safe.** Stable records are not rewritten. RSI schedule markers merge by latest
  timestamp/week, and colliding nightly locks collapse to one Project lock; a running lock stays running.
- **Never guesses.** Legacy ownerless records map only on one exact host Project-root match. Unmatched or
  ambiguous records remain unchanged and read-only. Existing Project settings are not rebuilt from older
  Workspace configurations on restart. A new migrated binding gets its root and branch from Host/Project
  configuration, never a session directory or current session branch.
- **Conflict handling.** When two old Workspace configurations for one Project disagree, the Project is paused
  with a visible reason. Review the policies, save the intended settings with automation unpaused, and the
  conflict clears. Other stored settings survive migration and restarts.

### Manual mapping

The migration screen lists each legacy owner the migration refused to guess and any exact-match Project
candidates. A target Project must already be bound, and the journal revision is checked when the choice is
saved. Manual mappings remain sticky across automatic reruns.

Ownerless Legacy Goals, RSI records, project memories, proposals, and approvals are never assigned by guessing.
The same banner lists their `id`, `title`, `status`, and `kind` as read-only summaries; they remain untouched
on disk until an explicit mapping gives them an owner.

A mapping cannot be reassigned after records move. Recovery uses the recorded backup directory: stop the
plugin, restore the pre-migration store (and global-memory store when applicable), and confirm no `pending` or
`unknown` effects remain before rolling back.

Legacy `ProjectConfig` records in `stateDir/projects/` are **read only** by the migration, for each legacy
owner's `repoPath`. Nothing writes them any more and they are never deleted. Keep them until every record is
mapped.

### Known limitations

- A Project held by a manually mapped owner whose records were later deleted stays held; releasing it means
  editing `journal.manual` by hand.
- If a non-lock migrated filename is already occupied, the source is preserved with its owner backfilled and
  the collision is listed in `journal.conflicts`.
- An install whose legacy projects were auto-mapped before the one-owner rule keeps that mapping, while a
  fresh migration of the same directory would refuse it. Two installs with identical state can therefore
  disagree depending on when they first migrated.

## Recovery

On initialization the plugin migrates legacy state, reconciles effects, then starts the scheduler. If either
ownership migration fails, the plugin keeps history, mapping, and settings available, but blocks new
Goals, scans, and scheduler startup. Resolve the reported error and save Host settings to retry both
migration stages, or reload the plugin. State writes use a
same-directory temporary file, `fsync`, and atomic rename. Corrupt JSON raises `STATE_CORRUPT` and is
preserved; the plugin never silently resets it.

Effects are reconciled in the repository of the Project that owns their Goal. A Goal with no explicit
Project owner stays ownerless and read-only: recovery neither reconciles it against a guessed repository
nor changes its Goal, effect, lock, or cooldown state. Mapping the Goal is the only way to make it runtime-owned.

- `pending`/`unknown` push: compare the remote branch SHA with the commit that was reviewed.
- `pending`/`unknown` PR: check whether the PR exists.
- `pending`/`unknown` merge: check PR state and confirm the merged SHA.
- Confirmed effects are never replayed.
- An effect that cannot be reconciled blocks its goal and records an audit event.

Expired execution leases become `unknown` and are reconciled before new work. If a permission request or
external failure blocks a goal, resolve it in Paseo or inspect the effect, then use the console's risk
approval with a reason.

### Failed executions

New failed attempts record the failed stage, a summary of the available evidence, and a suggested
next action. The Goal's activity history retains the failure and any subsequent agent report.

In `auto-low-risk` mode, a low-risk non-RSI Goal can receive one automatic implementation retry
when a required trusted command reports a recognizable test or compiler failure before delivery.
The repair agent reuses the original worktree, investigates and reproduces the failure, then makes
a scoped fix if it finds a cause in the repository. The delivery pipeline repeats verification and
independent review. Review findings, unavailable checks, environment and access failures, and Goals
with a recorded delivery effect use the existing manual recovery actions. When a delivery effect
has an uncertain result, reconcile the remote state before retrying.

### Interrupted executions

An interrupted execution is never replayed. Every execution records a checkpoint as it is created — the
worktree, the planner agent, the implementation agent, and the provider launch — so the plugin knows
exactly what existed before the process died. State recovery marks the lock of an interrupted execution
`unknown` and releases its lease, and records a `recovery.execution.interrupted` audit event for a Goal
that was still `running` or `verifying`.

What may be continued depends on how far the execution got:

- A Goal whose implementation agent was still running is continued: the plugin re-attaches to that agent
  and keeps the work it made. A Goal that only reached the planner is continued by re-attaching to the
  planner, reading back the plan it produced, and implementing that plan in the same worktree. A Goal
  whose worktree exists but whose plan does not is planned again in that worktree. A Goal whose run
  predates the checkpoint still recorded its implementation agent; that agent is re-attached to, never
  replaced by a second one.
- A Goal whose verification was interrupted is resumed on the commit that was already recorded. The
  verification is only resumed when the run records a base, a head, and a worktree, when the worktree
  still points at that head, and when no outbound effect — a push, a pull request, a merge — was recorded.
  The commit is not rewritten, and the evidence already recorded for that commit is reused.
- A Goal that was interrupted between "the merge was decided" and "the merge effect was recorded" is
  returned to the pull-request stage: the merge effect is written before the merge is issued, so without
  it no merge was ever sent. The veto deadline it already had is kept, so the merge is never allowed
  earlier than that window.
- A Goal that cannot be continued safely is blocked with a reason that names an action a person can
  actually take in the console. Its recorded evidence and effects are kept, and nothing is replayed: a
  blocked Goal is never failed and never silently retried.

Execution is globally serial: one Goal runs at a time across every Project, so the repositories, ports,
and verification environments of two Projects are never used at the same time. The tick only claims Goals
and hands them to that single queue, so a tick — and with it the boot, every RPC, and the agent turn hook —
is never held by a running execution. That matters at startup, because the planner agent of the first
execution waits for the agent turn hook. A Goal can wait in that queue for a long time, so everything
that decides whether it may start is read again right before it starts: the Goal, its Project, and the
lock that owns the dispatch. A Goal that was canceled, paused, or blocked in the meantime does not start,
a Project that was paused or archived does not run, and a lock that was reclaimed in the meantime is not
written over.

A Goal that waits for CI, for the veto window, or for a person keeps its Goal but holds no lease: a
settled dispatch expires its lease immediately and schedules the next attempt for the following tick. Such
a Goal is therefore revisited on every normal tick without holding its Project for an hour, and it never
keeps another Project from starting its own work.

## Logs and sensitive data

State and command output redact token, secret, password, authorization, cookie, and private-key patterns.
Command output is capped at 1 MB and times out after five minutes by default. Do not put credentials in goal
text, approval reasons, or repository files. Paseo daemon logs may still contain provider output; restrict
host access accordingly.

A failed clarification writes one plugin log line:
`goal-agent clarification failed {"goalId":…,"provider":…,"phase":…,"error":…}`. It carries the
identifiers needed to find the Goal and the redacted error, never the goal text or the model output.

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

On a configured host with at least two Paseo Projects, also verify:

**Project isolation**

- Select Project A, then B: Goals, RSI reports, memory, and settings do not mix between them.
- Create and confirm a Goal in A; its execution Worktree metadata records A's Project scope in `ownerWorkspaceId`.
- Run an RSI scan in A; the resulting reports and opportunities belong only to A.
- A Goal, opportunity, memory, skill, or policy ID from B is not reachable or mutable while A is selected.
- Multiple sessions of A share one Project's history; A appears once in the picker.
- A Project without sessions can be selected, and archiving one session does not disable its Project.

**Archive, outage, and restore**

- Pause or remove A: its history remains readable and no new Goal, scan, or execution starts.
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

- Desktop, tablet, and mobile console layouts remain operable in both themes, including the Project picker,
  Host settings without a selection, and the mapping banner.

If the Paseo CLI or configured host is unavailable, record each check as **Not run** with the reason.
