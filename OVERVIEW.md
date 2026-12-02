# Goal agent console contract

The plugin exposes a read-only Workspace-scoped snapshot, a dedicated Host-level sidebar count, plus validated
Workspace, goal, RSI, migration, and settings RPCs. The console has six areas: overview, goals, execution, acceptance, RSI/learning, and settings.

A **Paseo Workspace** is the project boundary. Every business RPC carries `workspaceId`, and the server proves
record ownership before any mutation; a Goal, opportunity, memory, skill, or policy ID from Workspace B is not
reachable through Workspace A.

- Workspace RPCs: list the Host's Workspaces, and select one (validates it through Paseo, creates or reads its
  configuration, and returns the summary, config, and an optimistic revision).
- Snapshot: `goal-agent.snapshot` requires `workspaceId` and returns that Workspace's goals, run summaries,
  evidence, executions, lessons, nightly reports, RSI reports, opportunities, project memory, skill proposals,
  policy suggestions, maintenance runs, RSI state, and metrics — plus Host-level global memory and a Workspace
  summary for display. There is no unscoped snapshot.
- Sidebar count: `goal-agent.sidebar-count` is a dedicated read-only Host aggregate of actionable Goals,
  pending proposals, and approvals across every Workspace; it does not expose an unscoped snapshot.
- Goal RPCs: create, answer clarification, propose, confirm, pause/resume/cancel/reject, and risk decision.
- Questionnaire RPCs: save an answer draft without a model call, or submit the complete validated answer set
  for one understanding call. Confirmation accepts the user-edited restatement and assumptions with the spec.
- RSI RPCs: manual scan, opportunity decision, memory capture and purge, skill decision, policy decision.
- Migration RPCs: read the Workspace-migration status (including read-only summaries for ownerless Legacy
  Goals, RSI records, project memories, proposals, and approvals), and map one unmapped legacy project to a
  Workspace.
- Settings RPCs: Host settings (native-authoritative read-only state directory, global memory, maintenance
  cadence, Workspace defaults) and Workspace settings (per-Workspace policy and pause), both with optimistic
  revisions. Workspace identity and binding fields — repository path, Paseo project, base branch — are
  read-only and never client-writable.
- User mutations are audited as `paseo-client`; scheduler and delivery mutations are audited as `goal-agent`.
- There is no arbitrary shell RPC and no permission-response RPC.
- The client uses React Native primitives and Paseo UI only; it does not use DOM APIs.

Automation modes are `observe` (no code changes), `propose` (PR allowed, human merge), and
`auto-low-risk` (all gates plus veto window required). High-risk changes always require a person. Mode, veto
window, merge method, and RSI policy are per-Workspace; Host settings only supply the defaults a newly bound
Workspace starts from.

A paused, archived, missing, or unreachable Workspace is read-only: history stays readable and no new Goal,
scan, or execution starts. Reject, defer, and purge remain available as recovery actions.
