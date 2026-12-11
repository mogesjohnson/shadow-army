# agy ACP fixtures

Frames recorded from `agy acp` **1.5.23** (Antigravity ACP Server) in spike S6 part 3, 2026-12-10, on Windows. `agy-1.5.23.jsonl` holds three cases. Each line is `{ case, t, dir, msg }`: `t` is milliseconds from the start, `dir` is `out` (client to agy) or `in` (agy to client), and `msg` is the JSON-RPC frame. `src/v2/agy.test.ts` replays them; `AGY_FIXTURE_VERSION` in `src/v2/agy.ts` names this version.

- `slot`: `session/new` with the instructions in `_meta.antigravity.systemPrompt.append`, one turn, its `usage`.
- `perm`: a write that the owner's pre-tool hook refused, seen as a `tool_call_update` with `status: "failed"` and `rawOutput` beginning `tool call denied by pre-tool hook`.
- `resume-b`: a new process reopening an earlier session with `session/resume`, which answers from its history and replays nothing.

Cut down from the recording: `available_commands_update` notices, `configOptions`, all models but the first, and `authMethods` to their ids are removed; each case stops at the first turn's answer. Home paths are replaced with `C:\Users\USER` and the temporary folder with `agy-fixture`. The recording client offered `fs` and `terminal`; the adapter offers neither.

**No `session/request_permission` was recorded.** On this machine the owner's agy hook decides each tool call before agy asks, so agy never sent one (the request timed out after 120 s). The tests relay a scripted request instead; a live one needs a setup without that hook, which is the owner's to allow.
