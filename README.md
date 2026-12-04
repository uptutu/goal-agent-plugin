# goal-agent-plugin

Goal-driven workflow plugin for Paseo: clarify and confirm a goal, implement it in an isolated worktree,
verify the exact commit, independently review it, open a PR, and merge only through explicit risk gates.
It also persists RSI cooldowns, nightly reports, lessons, and recoverable external effects.

## Projects are the management boundary

A **Paseo Project** is the management boundary. Goals, RSI reports and opportunities, project memory,
nightly reports, lessons, and automation policy belong to the Project selected in the console. Multiple
sessions of one Project share that history; Projects without an active session are selectable too.
Project identity and root directory come from Paseo. The execution baseline comes from trusted Host
configuration, rather than a session's current branch. The client cannot supply a repository path.

The Chinese product name is **超级目标**. The plugin keeps its runtime ID, `goal-agent`, and one Host-level
state directory. For storage compatibility, existing management-owner fields such as `workspaceId` contain
`project:v1:<Paseo project ID>`. A run's `workspaceId` continues to identify its actual isolated execution
Workspace.

Select a Project before opening scoped history. Host settings remain accessible without a selection.
The sidebar badge is a separate Host-level aggregate of actionable Goals, pending proposals, and approvals.
A removed Project, inaccessible root, or Paseo outage blocks new work while stored history stays readable.
Archiving a session does not archive its parent Project.

After selection, the console checks the Project root for `AGENTS.md`, `LESSONS.md` and
`docs/code-standards.md`. If any are missing, it offers **Initialize project workflow** before normal
implementation. The action creates a bounded maintenance Goal: an agent derives only the missing files
from repository evidence, preserves existing files, and sets the `LESSONS.md` reviewed-through watermark
to the base HEAD. The result still needs specification confirmation and independent review. Unreadable
or non-file workflow paths must be repaired manually; the plugin never overwrites them. Other Goals are
blocked from execution until the workflow is ready. Clarification, planning, implementation and review
share the same workflow, scope and evidence contract. An interrupted run rechecks readiness before it
continues planning or starts another implementation agent; an already-running implementation agent is
only re-attached to, never interrupted or duplicated by this check.

Settings are split to match: **Host settings** cover the state directory, global memory, maintenance cadence,
and the defaults applied to newly bound Projects. **Project settings** cover that Project's own provider,
automation mode, veto window, merge method, nightly time, timezone, RSI policy, and pause.

## Project RSI and memory

RSI continuously reviews security, performance, logic, goal progress, feature opportunities, architecture, and
dependency health **within one Project**. It produces evidence-backed reports and a pre-deduplicated
opportunity backlog. Low-risk opportunities can be auto-implemented only inside an explicit pre-authorization
policy; new features and product decisions always require a person.

Project memory captures lessons and corrections per Project. Global memory stores sanitized, cross-Project
patterns and requires at least two Projects and three distinct dates before promotion. Multiple sessions of
one Project count as one source. Weekly maintenance
proposes cleanup, and monthly maintenance proposes skills; permanent deletion and skill/policy approval remain
user actions.

See [docs/rsi-memory-operations.md](docs/rsi-memory-operations.md) for configuration and acceptance details.
See [docs/four-capabilities-upgrade.md](docs/four-capabilities-upgrade.md) for the asset activation,
integration, delivery evidence, and learning feedback upgrade, including its remaining deployment boundaries.

> **Trust boundary:** this plugin is trusted, non-sandboxed server code. It can start Paseo agents and run
> confirmed argv commands. Install it only from a source you trust.

See [OVERVIEW.md](OVERVIEW.md) for the surface contract and
[docs/goal-agent-operations.md](docs/goal-agent-operations.md) for setup, recovery, and acceptance procedures.

## Layout

```text
paseo-plugin.json   manifest (id, Paseo requirement)
index.server.ts    settings, RPC, scheduler bootstrap, Paseo/Git orchestration
index.client.tsx   goal console and settings screen
client/            React Native goal, evidence, learning, Project picker, and settings views
server/            state machine, atomic store, scheduler, verification, delivery, recovery
server/projects/   Project resolver, registry, API, and scope migration
server/workspaces/ legacy mapping, ownership checks, and safe storage keys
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

### First run: set the state directory

The plugin keeps goals, RSI reports, and memory in a **state directory**, and it has no default: the user
confirms the path, because it decides where that history lives. On a fresh install the console shows a first-run
card with a suggested path (`<Paseo home>/goal-agent-state`); save it and the plugin boots with it on the next
call — no reload, no daemon restart. The same value can be set in Paseo's own settings
(Settings → Plugins → goal-agent); Paseo 0.17.6 has no `paseo plugin settings` command.

The Goal agent Host form displays the value read-only, because the state directory is native-authoritative and
the plugin must not move its own store. Moving it later is a separate action: the plugin keeps serving the
directory it booted with until it is reloaded, and the old files stay where they are. There is nothing else to configure for identity:
pick a Paseo Project in the console rather than entering a repository path. The server
initializes its store when the first plugin RPC or agent-turn hook supplies a Paseo API context; open the
console once after installation or reload.

Select a Project in the picker, then the console supports creating goals, answering clarification, confirming
specifications, pausing/resuming, canceling, risk decisions, execution status, evidence (`Not run` included),
nightly reports, lessons, and Host/Project settings. `stateDir` changes require Paseo's native settings,
followed by a plugin reload.

## Upgrading from earlier ownership models

On boot the plugin maps legacy single-project records by exact host Project-root match, then moves older
Workspace-owned records to their parent Project scope. Both migrations back up changed stores and keep
journals. Unmatched records stay read-only and appear in the manual mapping banner. Conflicting policies
pause the Project until a user reviews and saves the intended settings. Existing Project settings
survive restarts, and actual execution Workspace IDs remain unchanged.
See [docs/goal-agent-operations.md](docs/goal-agent-operations.md#project-scope-migration) for backups,
crash recovery, manual mapping, and limitations.

Clarification uses a single questionnaire round. Every question is derived from first principles and includes
its decision impact, option benefits/costs/risks, a recommendation with rationale, reversibility, and a custom
answer field. Answers are submitted together so the Agent is called once to produce an editable goal
understanding. The user can save answer drafts without calling the Agent, edit the restatement, assumptions,
scope and acceptance criteria, and explicitly confirm before the specification hash is pinned and execution starts.

Set **Agent language** under **Goal agent settings → Host settings → Runtime**. **Follow Paseo** uses the
last app language synced to this host, including for scheduled jobs. English, Simplified Chinese, and
Traditional Chinese can be selected explicitly. The preference applies to newly launched Agents.
Before the first sync in automatic mode, Agents infer the language from the goal as before.

Content presented for user answers, confirmation or approval must explain the concrete work and observable
result in the selected response language. Questionnaire choices, goal descriptions, acceptance criteria, plans, review
explanations and RSI proposals use concise, self-contained sentences instead of unexplained milestone codes
or script names. Agents resolve those names from repository evidence and disclose unresolved meanings as
assumptions. Exact IDs, commands, paths and verification evidence remain in their structured fields.

See [目标生命周期与恢复](docs/goal-lifecycle.md) for goal list organization, failure states and recovery behavior.

## Safety invariants

- A Project is the management boundary: no RPC mutates a record another Project owns, and cross-Project
  access returns `NOT_FOUND` rather than leaking existence.
- No new Goal, scan, or execution starts in a paused, missing, or unreachable Project; its history
  stays readable.
- Goal implementation always runs in a new isolated Paseo Worktree, never directly in the Project root.
- Non-Git Projects allow scheduled/manual read-only RSI analysis, but code execution and auto-implementation stay blocked.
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
