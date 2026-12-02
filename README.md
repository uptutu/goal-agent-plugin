# goal-agent-plugin

Goal-driven workflow plugin for Paseo: clarify and confirm a goal, implement it in an isolated worktree,
verify the exact commit, independently review it, open a PR, and merge only through explicit risk gates.
It also persists RSI cooldowns, nightly reports, lessons, and recoverable external effects.

## Workspaces are the project boundary

A **Paseo Workspace** is the one project boundary. Goals, RSI reports and opportunities, project memory,
nightly reports, lessons, and automation policy all belong to the Workspace you select in the picker at the
top of the screen — they never mix between Workspaces. Workspace identity, directory, and base branch all come
from Paseo; the plugin never accepts a repository path from the client.

Two Paseo Worktrees over the same repository are two independent Workspaces with their own Goals and RSI. The
plugin keeps one Host-level state directory, and every record in it records which Workspace owns it.

Select a Workspace before opening a scoped screen: with no selection those screens have no history to show,
because snapshots are Workspace-scoped. The sidebar badge is a separate Host-level aggregate of actionable
Goals, pending proposals, and approvals. Archiving a Workspace, losing its directory, or a Paseo outage blocks
*new* work only — history stays readable, and restoring the Workspace makes its existing state usable again.

Settings are split to match: **Host settings** cover the state directory, global memory, maintenance cadence,
and the defaults applied to newly bound Workspaces. **Workspace settings** cover that Workspace's own provider,
automation mode, veto window, merge method, nightly time, timezone, RSI policy, and pause.

## Workspace RSI and memory

RSI continuously reviews security, performance, logic, goal progress, feature opportunities, architecture, and
dependency health **within one Workspace**. It produces evidence-backed reports and a pre-deduplicated
opportunity backlog. Low-risk opportunities can be auto-implemented only inside an explicit pre-authorization
policy; new features and product decisions always require a person.

Project memory captures lessons and corrections per Workspace. Global memory stores sanitized, cross-Workspace
patterns and requires at least two Workspaces and three distinct dates before promotion. Weekly maintenance
proposes cleanup, and monthly maintenance proposes skills; permanent deletion and skill/policy approval remain
user actions.

See [docs/rsi-memory-operations.md](docs/rsi-memory-operations.md) for configuration and acceptance details.

> **Trust boundary:** this plugin is trusted, non-sandboxed server code. It can start Paseo agents and run
> confirmed argv commands. Install it only from a source you trust.

See [OVERVIEW.md](OVERVIEW.md) for the surface contract and
[docs/goal-agent-operations.md](docs/goal-agent-operations.md) for setup, recovery, and acceptance procedures.

## Layout

```text
paseo-plugin.json   manifest (id, Paseo requirement)
index.server.ts    settings, RPC, scheduler bootstrap, Paseo/Git orchestration
index.client.tsx   goal console and settings screen
client/            React Native goal, evidence, learning, Workspace picker, and settings views
server/            state machine, atomic store, scheduler, verification, delivery, recovery
server/workspaces/ Workspace resolver, registry, ownership checks, and safe storage keys
shared/            Zod domain schemas, RPC contracts, settings and snapshot schemas
```

## Install and verify

```bash
npm install
npm run verify
paseo plugin install /absolute/path/to/goal-agent-plugin
```

Install from Git instead to get version discovery and updates:

```bash
paseo plugin install git:https://github.com/uptutu/goal-agent-plugin.git --id goal-agent
paseo plugin update goal-agent --check    # preview the proposed revision
paseo plugin update goal-agent            # apply, after approval
paseo plugin update --all --check         # preview every managed plugin
```

A Git install compiles without `node_modules`, so the plugin may not import the SDK's dev peer
`@getpaseo/client`; `server/paseo-types.ts` derives the API types from the host-provided SDK
contract instead. A directory install is skipped by the updater: edit the directory and run
`paseo plugin reload goal-agent`.

Deploy a code change to a daemon that holds the Git install:

```bash
# local
npm run verify
git push github main

# daemon
paseo plugin update goal-agent --check   # preview the proposed revision
paseo plugin update goal-agent --yes     # apply
paseo plugin ls goal-agent               # expect running at the new revision
```

The daemon follows the remote default HEAD, so a push is enough: no file copy and no reload.

Set **`stateDir`** through Paseo's native settings or `paseo plugin settings` on first run. The Goal agent
Host form displays this native-authoritative value read-only; it cannot move the state store. `stateDir` is
deliberately not defaulted to a development path. There is nothing else to configure for identity: a project
is a Paseo Workspace, so you pick one in the console rather than entering a repository path. The server
initializes its store when the first plugin RPC or agent-turn hook supplies a Paseo API context; open the
console once after installation or reload.

Select a Workspace in the picker, then the console supports creating goals, answering clarification, confirming
specifications, pausing/resuming, canceling, risk decisions, execution status, evidence (`Not run` included),
nightly reports, lessons, and Host/Workspace settings. `stateDir` changes require Paseo's native settings or
the settings CLI, followed by a daemon restart/plugin reload.

## Upgrading from a single-project install

On every boot the plugin backs up `stateDir` (only when something will change) and migrates legacy
project-scoped records onto Workspaces, matching each legacy `repoPath` against a Paseo Workspace directory by
exact path. The migration never guesses: a legacy project with zero or several matches stays unmapped, and the
console shows a banner where you pick its Workspace explicitly. A Workspace can own only one legacy project,
and an applied automatic mapping remains pinned if Paseo directories later change.
See [docs/goal-agent-operations.md](docs/goal-agent-operations.md#workspace-migration) for the backup location,
the journal, and the known limitations.

Clarification uses a single questionnaire round. Every question is derived from first principles and includes
its decision impact, option benefits/costs/risks, a recommendation with rationale, reversibility, and a custom
answer field. Answers are submitted together so the Agent is called once to produce an editable goal
understanding. The user can save answer drafts without calling the Agent, edit the restatement, assumptions,
scope and acceptance criteria, and explicitly confirm before the specification hash is pinned and execution starts.

## Safety invariants

- A Workspace is the project boundary: no RPC mutates a record another Workspace owns, and cross-Workspace
  access returns `NOT_FOUND` rather than leaking existence.
- No new Goal, scan, or execution starts in a paused, archived, missing, or unreachable Workspace; its history
  stays readable.
- Goal implementation always runs in a new isolated Paseo Worktree, never in the management Workspace directory.
- Non-Git Workspaces allow scheduled/manual read-only RSI analysis, but code execution and auto-implementation stay blocked.
- No implementation starts before `clarifying → awaiting-confirmation → approved`.
- Objective evidence is collected after the implementation commit and bound to that HEAD.
- A required failed or `Not run` check blocks PR creation.
- Permission requests block the pipeline and are never answered automatically.
- Independent review must pass for the same HEAD that is pushed and merged.
- Only low-risk changes in `auto-low-risk` mode can merge automatically, after the veto window.
- Push, PR, and merge effects are persisted as `pending`, `confirmed`, or `unknown`; restart reconciles
  unknown effects before scheduling more work.
- Commands use argv with `shell: false`; output is truncated and credential-like values are redacted.

## Verification status

`npm run verify` runs the Vitest suite and TypeScript check. Paseo loading, reload, logs, and real UI use
must be run on a host with the Paseo CLI; see the operations guide for the exact acceptance commands.
