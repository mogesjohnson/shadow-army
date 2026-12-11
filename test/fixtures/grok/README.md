# grok contract fixture (M2-AC1, M2-AC2, M2-AC6, M2-AC7, M2-AC11)

> **grok: untested (no subscription, 2026-12-10): built and tested against fakes only; live runs and recordings are not possible.**

Not recorded yet: it waits on the owner's recording (VER-4), as claude's and codex's do. `src/v2/grok.test.ts` covers the same rules with hand-written ACP frames shaped like grok 1.0.70's real ones from probe P-1 and spike S6. The fixture replays a real session through `GrokChannel`.

## What it must hold

One long-lived `grok --permission-mode plan agent --no-leader stdio` process (`--permission-mode` is a top-level option that `grok agent` rejects, so it goes before `agent`), recorded by the owner at `supervised` **with `~/.grok/config.toml` set to `permission_mode = "always-approve"`** (CH-4), with these turns in one session:

1. The two-prompt task's first prompt, then its second prompt (section 5.1).
2. A prompt that writes a file, and one that runs a shell command, so grok sends `session/request_permission` for each although the user config always approves (M2-AC2). The owner rejects both (`reject-once`).
3. A long reply stopped mid-turn with `session/cancel`, then "In one short sentence: what did I ask you for in my previous message?" (CH-10, M2-AC6).
4. A prompt that asks for a write, stopped with its `session/request_permission` still open (M2-AC7).
5. A second process that reopens the session with `session/load` by its id and asks the same question (CH-9, M2-AC11).

A second, shorter recording at `auto` (`grok --permission-mode auto agent --no-leader stdio`) shows the session running in auto, not always-approve (CH-4).

Every line is kept as grok wrote it, in order, with each line the channel wrote to grok's stdin beside it. It must show:

- `initialize`'s answer, with `agentCapabilities.loadSession` and `_meta.agentVersion`;
- `session/new` (and `session/load`) with `_meta.rules`, and their answers' `configOptions` and `models`;
- each prompt result's `_meta.usage`, so section 5.1 can say which field holds which: whether `inputTokens` holds `cachedReadTokens` (the channel assumes it does, as xAI's API counts prompt tokens), whether `outputTokens` holds reasoning tokens, and whether a cost is given (M2-AC1);
- for the stop: everything grok sent between `session/cancel` and the `session/prompt` answer with stop reason `cancelled`, and that answer's `_meta.usage`;
- for the open request: the request, `session/cancel`, the channel's `cancelled` answer, and the order of grok's `interaction_resolved` notification and the prompt's answer (probe P-1: grok ended the turn without waiting for the answer);
- for the resume: what `session/load` replays before it answers.

## Open probes for the recording

- **The model.** The channel sets the soldier's model with `session/set_config_option` (`configId: "model"`) when `session/new` lists a `model` option at another value. grok 1.0.70 lists `model` and `reasoning_effort` options (probe P-15); whether it accepts the call is not yet seen live.
- **Context size.** The channel reads ACP's `usage_update` (`used`, `size`) where grok sends it. Whether grok sends it, or only `_x.ai/` notifications, is not yet seen.
- **Rules on resume.** The channel sends `_meta.rules` with `session/load` too, so a resumed session has the instructions whatever grok keeps. Whether grok then holds them twice (SI-4), and whether any replayed update comes after `session/load`'s answer, are not yet seen.
- **The mode grok runs in.** grok's `session/new` lists no modes (probe P-15), so the channel cannot compare the mode grok reports with the one passed (CH-7). The `always-approve` recording above is the evidence that the flag wins.

## Frame shapes not backed by evidence (Claude review 261, C3)

The unit tests' hand-written frames for these have no recorded grok behind them; spike S6 for grok 1.0.70 stopped at login, so no turn ran. Each waits on this fixture:

- the `session/request_permission` params and option ids (probe P-1 ran 2026-10-28, not S6), and whether grok closes an open request on `session/cancel`;
- `_meta.usage`'s field names, and whether `inputTokens` includes `cachedReadTokens`;
- `usage_update` (`used`, `size`);
- `session/new`'s `configOptions` and `session/set_config_option`;
- the rate-limit and context-overflow error messages `grokNativeError` matches;
- what `session/load` replays.

Backed by S6: `initialize`'s `agentCapabilities.loadSession` and `_meta.agentVersion`; `session/new`'s `-32000 "Authentication required"` with `data: "no auth method id provided"`; and `session/cancel` followed by a `session/prompt` answer with `stopReason: "cancelled"` with history kept (grok 1.0.50).

## Header (VER-4)

The file records its date, the grok version (`_meta.agentVersion`) and the model. It was recorded in a clean checkout of the commit under test, in a throwaway folder, with no secret in the file tree or in grok's environment beyond its own login, redacted (WSP-8), and read whole by the owner before it was committed; the PR says so. When it is recorded, `GROK_FIXTURE_VERSION` in `src/v2/grok.ts` is set to its version (CH-8).

## Not covered by this fixture

A refused prompt (rate limit, login, context overflow), an unparseable line, the 30 s stop fallback and a lost process come from the unit tests (M2-AC10).

## The replay (not built yet)

There is no replay runner at this head: it is built with the fixture, once the owner has recorded and read it. Until then M2-AC1's, M2-AC6's and M2-AC11's grok replays, and M2-AC2's always-approve replay, are `not_run`.
