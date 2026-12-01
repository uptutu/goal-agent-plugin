# goal-agent-plugin

Goal-driven workflow plugin for Paseo: clarify and confirm a goal, implement it in an isolated worktree,
verify the exact commit, independently review it, open a PR, and merge only through explicit risk gates.
It also persists RSI cooldowns, nightly reports, lessons, and recoverable external effects.

## Project RSI and memory

The RSI workspace continuously reviews security, performance, logic, goal progress, feature opportunities,
architecture, and dependency health. It produces evidence-backed reports and a pre-deduplicated opportunity
backlog. Low-risk opportunities can be auto-implemented only inside an explicit pre-authorization policy;
new features and product decisions always require a person.

Project memory captures lessons and corrections. Global memory stores sanitized, cross-project patterns and
requires at least two projects and three distinct dates before promotion. Weekly maintenance proposes cleanup,
and monthly maintenance proposes skills; permanent deletion and skill/policy approval remain user actions.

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
client/            React Native goal, evidence, learning, and settings views
server/            state machine, atomic store, scheduler, verification, delivery, recovery
shared/            Zod domain schemas, RPC contracts, settings and snapshot schemas
```

## Install and verify

```bash
npm install
npm run verify
paseo plugin install /absolute/path/to/goal-agent-plugin
```

Configure `stateDir` and `repoPath` in the Goal agent settings screen on first run, or use
`paseo plugin settings`. `stateDir` is deliberately not defaulted to a development path. The server
initializes its store when the first plugin RPC or agent-turn hook supplies a Paseo API context; open the
console once after installation or reload.

The console supports creating goals, answering clarification, confirming specifications, pausing/resuming,
canceling, risk decisions, execution status, evidence (`Not run` included), nightly reports, lessons, and
operational settings. `stateDir` changes require the settings CLI and a plugin reload.

Clarification uses a single questionnaire round. Every question is derived from first principles and includes
its decision impact, option benefits/costs/risks, a recommendation with rationale, reversibility, and a custom
answer field. Answers are submitted together so the Agent is called once to produce an editable goal
understanding. The user can save answer drafts without calling the Agent, edit the restatement, assumptions,
scope and acceptance criteria, and explicitly confirm before the specification hash is pinned and execution starts.

## Safety invariants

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
