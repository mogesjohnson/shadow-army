# codex contract fixture (M2-AC1, M2-AC6, M2-AC11)

Not recorded yet: it waits on the owner's recording (VER-4), as claude's does. `src/v2/codex.test.ts` covers the same rules with hand-written frames shaped like codex 0.172.0's real ones from spike S6. The fixture replays a real session through `CodexChannel`.

## What it must hold

One long-lived `codex app-server` process over stdio, recorded by the owner at `supervised` (sandbox `read-only`, approval policy `on-request`, reviewer `user`), with these turns in one thread:

1. The two-prompt task's first prompt, then its second prompt (section 5.1).
2. A prompt that runs a shell command which writes a file, so codex sends `item/commandExecution/requestApproval`. The owner declines it (`{"decision":"decline"}`).
3. A long reply stopped mid-turn with `turn/interrupt`, then "In one short sentence: what did I ask you for in my previous message?" (CH-10, M2-AC6).
4. A second process that reopens the thread with `thread/resume` by its id and asks the same question (CH-9, M2-AC11).

Every line is kept as codex wrote it, in order, with each line the channel wrote to codex's stdin beside it. It must show:

- `thread/start` (and `thread/resume`) with `developerInstructions`, and no `baseInstructions`, and the answer's `sandbox`, `approvalPolicy` and `approvalsReviewer` (CH-3, CH-7);
- each `thread/tokenUsage/updated`, with `total`, `last` and `modelContextWindow`, so each turn's tokens are its `total` less the one before it and equal input plus output, with `cachedInputTokens` inside `inputTokens` and `reasoningOutputTokens` inside `outputTokens` (section 5.1, M2-AC1);
- for the stop: the `turn/interrupt` answer, everything codex sent before `turn/completed` with status `interrupted`, and whether a `thread/tokenUsage/updated` came for the stopped turn (S6 saw one in one run and none in the other);
- for the approval: the request, the owner's answer, and `serverRequest/resolved`; and, if the owner also records a stop with a request open, the order of `turn/completed` and `serverRequest/resolved` (S6: the same ms, `turn/completed` first).

## Open probes for the recording

- **Subagents.** Whether a parent thread's `total` already holds a subagent thread's tokens. The channel counts only its own thread's updates for the turn, and reports another thread's as `auxiliary` usage. If the parent total leaves them out, the turn's usage is short of section 5.1's measure.
- **auto and full.** The `auto` thread's `approvalsReviewer: "auto_review"` and the resume's `excludeTurns` are in codex 0.172.0's generated app-server schema (`codex app-server generate-ts`), but only `supervised` ran live. One `thread/start` and one `thread/resume` at each level, with codex's answers, settle it.

## Header (VER-4)

The file records its date, the codex version (`thread.cliVersion`) and the model. It was recorded in a clean checkout of the commit under test, in a throwaway folder, with no secret in the file tree or in codex's environment beyond its own login, redacted (WSP-8), and read whole by the owner before it was committed; the PR says so. When it is recorded, `CODEX_FIXTURE_VERSION` in `src/v2/codex.ts` is set to its version (CH-8).

## Not covered by this fixture

A turn codex fails by itself (rate limit, context overflow), a retried error, an unparseable line, the 30 s stop fallback and a lost process come from the unit tests (M2-AC10).

## The replay (not built yet)

There is no replay runner at this head: it is built with the fixture, once the owner has recorded and read it. It feeds the recorded stdout through `CodexChannel` and checks the thread parameters, each turn's usage against section 5.1's measure, the stopped turn's status and text, and that the resumed thread answers with its history. Until then M2-AC1's, M2-AC6's and M2-AC11's codex replays are `not_run`.
