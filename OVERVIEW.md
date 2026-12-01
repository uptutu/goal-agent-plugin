# Goal agent console contract

The plugin exposes a read-only snapshot plus validated goal and settings RPCs. The console has six areas:
overview, goals, execution, acceptance, RSI/learning, and settings.

- Snapshot: `goal-agent.snapshot` returns legacy goal/proposal/run summaries plus evidence, executions,
  lessons, nightly reports, approvals, RSI reports, opportunities, project/global memory, skill proposals,
  policy suggestions, maintenance runs, RSI state, and operational metrics.
- Goal RPCs: create, answer clarification, propose, confirm, pause/resume/cancel/reject, and risk decision.
- Questionnaire RPCs: save an answer draft without a model call, or submit the complete validated answer set
  for one understanding call. Confirmation accepts the user-edited restatement and assumptions with the spec.
- Settings RPCs: read and optimistic save of operational project settings.
- User mutations are audited as `paseo-client`; scheduler and delivery mutations are audited as `goal-agent`.
- There is no arbitrary shell RPC and no permission-response RPC.
- The client uses React Native primitives and Paseo UI only; it does not use DOM APIs.

Automation modes are `observe` (no code changes), `propose` (PR allowed, human merge), and
`auto-low-risk` (all gates plus veto window required). High-risk changes always require a person.
