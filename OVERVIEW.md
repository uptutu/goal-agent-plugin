# Goal agent console contract · 超级目标

The plugin exposes a read-only Project-scoped snapshot, a dedicated Host-level sidebar count, plus validated
Project, goal, RSI, migration, and settings RPCs. The console has six areas: overview, goals, execution,
acceptance, RSI/learning, and settings.

A **Paseo Project** is the management boundary. Multiple sessions share one Project's history. For compatibility,
business RPCs carry the Project scope in `workspaceId` (`project:v1:<Paseo project ID>`). The server proves
record ownership before mutation; an object belonging to Project B is not reachable through Project A.
Actual execution Workspace IDs stay on run records as execution context.

- Project RPCs: list the Host's Projects, including Projects with no active sessions, and select one
  (validates it through Paseo, creates or reads its
  configuration, and returns the summary, config, and an optimistic revision).
- Workflow RPCs: inspect the selected Project's `AGENTS.md`, `LESSONS.md` and
  `docs/code-standards.md`, and create a bounded workflow-initialization Goal. Selection never writes
  repository files automatically. Existing files are preserved; missing files are proposed through the
  normal confirmation and independent-review gates.
- Snapshot: `goal-agent.snapshot` requires `workspaceId` and returns that Project's goals, run summaries,
  evidence, executions, lessons, nightly reports, RSI reports, opportunities, project memory, skill proposals,
  policy suggestions, maintenance runs, RSI state, and metrics — plus Host-level global memory and a Project
  summary for display. There is no unscoped snapshot.
- Sidebar count: `goal-agent.sidebar-count` is a dedicated read-only Host aggregate of actionable Goals,
  pending proposals, and approvals across every Project; it does not expose an unscoped snapshot.
- Goal RPCs: create, answer clarification, propose, confirm, pause/resume/cancel/reject, and risk decision.
- Questionnaire RPCs: save an answer draft without a model call, or submit the complete validated answer set
  for one understanding call. Confirmation accepts the user-edited restatement and assumptions with the spec.
- RSI RPCs: manual scan, opportunity decision, memory capture and purge, skill decision, policy decision.
- Migration RPCs: read the legacy-mapping status (including read-only summaries for ownerless legacy
  Goals, RSI records, project memories, proposals, and approvals), and map one unmapped legacy project to a
  Project. Boot also migrates earlier Workspace owners into Project scopes with backups and a journal.
- Settings RPCs: Host settings (native-authoritative read-only state directory, global memory, maintenance
  cadence, new-Project defaults) and Project settings (per-Project policy and pause), both with optimistic
  revisions. Project identity and binding fields — repository path, Paseo Project, base branch — are
  read-only and never client-writable.
- User mutations are audited as `paseo-client`; scheduler and delivery mutations are audited as `goal-agent`.
- There is no arbitrary shell RPC and no permission-response RPC.
- The client uses React Native primitives and Paseo UI only; it does not use DOM APIs.

Automation modes are `observe` (no code changes), `propose` (PR allowed, human merge), and
`auto-low-risk` (all gates plus veto window required). High-risk changes always require a person. Mode, veto
window, merge method, and RSI policy are per-Project; Host settings only supply the defaults a newly bound
Project starts from.

A paused, missing, inaccessible, or unreachable Project retains readable history and starts no new Goal,
scan, or execution. Reject, defer, and purge remain available as recovery actions.
