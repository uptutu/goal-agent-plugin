# Clarification timeout and goal titles — diagnosis and acceptance (2026-12-03)

## Symptom

Retrying clarification on an existing Goal with an explicitly selected agent exceeded the host's
30-second plugin RPC budget. The Goal title also showed a raw id or the full request text.

## Diagnosis

On 2026-12-02, Paseo 0.17.6 logs recorded a `pi/deepseek/deepseek-flash` clarification agent
starting at `15:51:27.948 UTC`. The plugin RPC timed out at `15:51:56.657 UTC` after 30 seconds.
The model returned a valid twelve-question questionnaire at `15:53:07.988 UTC`, about 100 seconds
after the agent started. A separate configured model was reported unavailable; the plugin must
keep that explicit error rather than silently changing providers.

The cause was that `clarify()` awaited both the atomic claim and the complete model round trip.
The title came from the specification title, request text or Goal id without a display cap.

## Changes

1. **Background clarification.** The RPC persists a claim and returns the Goal in its
   `generating` or `understanding` phase. The model call and commit continue in the background.
   The commit checks the run's request id, so a canceled Goal or a newer run cannot be overwritten.
   A failure blocks the Goal and can be retried with another available agent.
2. **Failure privacy.** Failures from the provider, transport or agent keep only a stable error code
   and safe error type in the plugin log. Their free text is not stored in the Goal or logged.
   Plugin-owned protocol errors keep a concise actionable reason.
3. **Proposal protocol.** Both clarification prompts state the exact `GoalSpecSchema` field names,
   the acceptance-criterion object fields and enumeration, and the questionnaire option types and
   counts. Each path includes a minimal proposal the parser accepts. The optional summary remains
   compatible with earlier valid proposals.
4. **Goal titles.** `shared/goal-title.ts` uses the same 35-character display cap and Unicode-aware
   cut for snapshot titles. The segmentation stops after the first character that proves a cut is
   needed, and already-compacted text is not compacted twice.

## Local acceptance

The independent `npm run verify` run passed all 841 tests in 74 files and the TypeScript check.
The new RPC and snapshot checks also failed against the original checkout. Restoring the
synchronous wait and raising the title cap in a temporary copy each failed its corresponding
regression test. The visual harness passed 234 checks across five widths and two themes using
a temporary test-host adapter for the missing `usePaseo` mock.

The targeted tests assert that both prompts contain a parser-accepted proposal example and the
complete schema contract; provider error text is absent from both the Goal record and captured
plugin logs; plugin-owned parse errors remain actionable; canceled Goals stay unchanged after a
late model response; and a 500,000-character title is segmented only through the 36th grapheme.
The family-emoji test asserts the exact truncated string.

## Isolated remote smoke

The smoke ran on `expenv` on 2026-12-03 local time (2026-12-02 UTC) using a temporary plugin id,
an independent `/tmp` source and state directory, and project settings with RSI disabled, global
memory off, and automation set to `propose`. It selected the `goal-agent-plugin` project and used
`pi/deepseek/deepseek-flash`.

The read-only task asked the agent to count level-one headings in `README.md` and return a proposal.
The create RPC returned in **24 ms** with phase `idle`; the first snapshot showed `generating` at
about **2.0 s**. Paseo logged the agent creation at `16:37:57.699 UTC` and its finish wait at
`16:38:04.819 UTC`. At about **10.1 s** after the create RPC, the snapshot showed
`awaiting-confirmation`, phase `ready`, and the semantic title `Count README level-one headings`
(31 characters). No confirmation or execution occurred.

The temporary plugin, source, settings and state were removed. The managed `goal-agent` plugin
remained running. A read-only count of its existing goal records found one canceled Goal before
cleanup. This smoke validated the direct-proposal path.

An independent run exercised the retry and questionnaire RPCs on a separate temporary instance
using a seeded blocked Goal and the same real Pi model. The review package initially omitted the
repository's `tsconfig.json`, which prevented the snapshot runtime from starting. The measurements
below were taken after restoring that file to the isolated source and reloading the test plugin.

| Action | RPC response | Result |
| --- | --- | --- |
| Retry clarification | 45 ms, `generating` | The questionnaire appeared after 21.4 s. The long request had a 35-character preview. |
| Submit both answers | 36 ms, `understanding` | The model returned an extra closing brace. The plugin recorded a parse failure and retained both submitted answers. |
| Retry with those answers | 37 ms, `understanding` | After 18.6 s the Goal reached `awaiting-confirmation`. The snapshot title matched the stored summary, `用 Markdown 列出 README 章节职责` (25 visible characters). |

Neither run confirmed the Goal or started implementation.

## Initial verification limits

- No changes were installed into the managed `goal-agent` checkout.
- The live acceptance used the same RPCs as the console. Clicking through an actual Paseo client
  remains unverified.

## Managed instance follow-up, December 3 (UTC+8)

At 01:15:22 and 01:22:53 the managed `goal-agent.invoke` RPC timed out. One agent took
187 seconds. Both responses contained nonempty acceptance criteria, but used `criterion`
or `text` in place of `description` and omitted required specification fields. Replaying both
responses against the installed revision `55a27cf` produced the same generic acceptance error.

The server now acknowledges the clarification claim while the model runs. An invalid proposal,
or malformed JSON while interpreting submitted answers, can trigger one correction using the
same resolved model and permissions. The server checks the active Goal and project again before
launch. A second invalid response leaves the answers available for retry, with field-level
feedback when the JSON can be validated.

The final isolated retry on `expenv` returned `understanding` in 36 ms. The real Pi model
produced four acceptance criteria and reached `awaiting-confirmation` in 17.1 seconds with the
submitted answer intact. The workspace verification passed 863 tests across 75 files and
the TypeScript check.

The managed plugin was hot-patched on top of `55a27cf`. Its reload and snapshot RPC succeeded.
Checksums for both existing Goal files matched before and after the reload. The affected Goal
is available for manual retry with its 12 saved answers.

The reversible patch on `expenv` is
`/root/.local/state/goal-agent-clarification.gSqwlFZi/clarification.patch`. To roll it back,
run `git apply --reverse --check` and then `git apply --reverse` with that patch in the managed
plugin checkout, followed by `paseo plugin reload goal-agent`. A fresh Git installation needs
a revision containing the fix.
