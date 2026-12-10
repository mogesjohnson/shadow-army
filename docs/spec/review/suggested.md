# Suggestions for the owner

Big changes and architecture questions. Only the orchestrator writes this file (RUNBOOK section 0.2).

The owner pre-approved the orchestrator's recommendations on 2026-11-23. Each entry says whether the work went ahead on its recommendation or waits for the owner. Newest first.

## S-13 Move agy's channel from stream-json to `agy acp` (2026-12-09, w460-s6-spec for aiconnections-ab)

From spike S6. agy 1.5.23 ships `agy acp`, an ACP server over stdio. Its changelog lists `session/cancel` (ends the prompt as `cancelled`), `session/request_permission` (closed on cancel), steering a running turn by sending another prompt, `default`, `accept-edits` and `plan` modes, and `session/resume`. S6 part 2 (2026-12-09, w463) then ran it live: cancel and steering match the changelog, and the approval relay was not reproduced (see Evidence). agy over stream-json has no stdin interrupt (only Ctrl+C) and no approval protocol, and a `control_request` ends the session with exit code 2 (S5). CH-5 now has agy on stream-json, so agy is stopped as a CLI with no interrupt and resumed by id (CH-10, CH-9, M2-AC6). Not tested: `agy acp`'s `session/request_permission` and `session/resume`, and agy's kill-and-resume over stream-json.

**Evidence from the live run (agy 1.5.23, `agy acp`):**

- `session/cancel` mid-turn: the original `session/prompt` ended with `stopReason: "cancelled"` 92 ms later, with non-zero `usage`, and the next prompt in the session knew the stopped one (history kept).
- A second `session/prompt` mid-turn was accepted: the first ended early with a plain `end_turn` and no usage, and the second answered the combined request.
- `session/request_permission` did not arrive in three runs (a file write, a shell command, the shell command under `accept-edits`), so it is **not reproduced**, not shown absent. The tool calls ended on their own, and the client advertised no fs or terminal capability, which may be why. The `auto` mode was not tried.
- grok 1.0.70, the other half of the spike, was blocked: not signed in, so its cancel, approval and steer stay untested.

- **Option A, stay on stream-json:** nothing changes in CH-5, CH-6 or Q4. agy keeps no stdin interrupt and no approval relay, and every stop is a kill and `--conversation` resume (not tested).
- **Option B, move agy to `agy acp` like grok:** agy gets a cancel, an approval relay and ACP resume, and shares grok's ACP adapter code. It changes CH-5 (the channel), CH-6 (agy's requests join the relay) and Q4, and adds an agy ACP contract fixture. The S5 finding that agy writes even in plan mode still stands, so the discarded snapshot stays.
- **Option C, finish the spike first:** cancel and steer are now seen live; still to run are a pending permission at the cancel (needs a way to make agy ask) and `session/resume`, then decide between A and B.
- **Recommended:** C, then B if the approval relay and resume match the changelog; if the relay cannot be made to appear, A. Nothing in v2.0's M2 depends on it, since A works today.
- **Decided (the owner, 2026-12-10, to orch-101): B.** "yes do B". The owner wants every soldier to work and send messages the same way. orch-101 runs a short check first (a permission request at cancel, `session/resume`), then the spec change (CH-5, CH-6, Q4) and an agy ACP adapter that shares grok's ACP code. Task: `.shadow/v2-tools/tasks/w494-agy-acp.md`.
- **Can be undone:** yes, inside the repository.
- **Status:** done (2026-12-10, w494-agy-acp for orch-102). Spec v0.33 moves agy to `agy acp` (CH-5, CH-6, CH-9, CH-10, SES-2, section 5.1, M2-AC2, M2-AC7, M2-AC8, M4-AC1, S6, Q4). S5's finding stands: agy still runs in a discarded snapshot and never writes.
- **Evidence from the check (S6 part 3, agy 1.5.23, `default` mode only, throwaway folders under `%TEMP%/w494-agy-acp/`; client and frames in `.shadow/v2-tools/spikes/agy-acp/`):**
  - `session/resume` in a new `agy acp` process, given the id of a session whose process had exited, answered "ZEBRA-4417", the code word from the earlier turn. `session/load` answered the same and first replayed the history as `user_message_chunk` and `agent_message_chunk` updates.
  - `session/new` with `_meta.antigravity.systemPrompt.append` (advertised in `initialize`'s `_meta`): the appended rule was followed in the first reply. This is the instructions slot Q4 asked about.
  - Usage on each `session/prompt` answer, per turn: `inputTokens` (uncached), `cachedReadTokens` (not `cacheReadTokens`), `cachedWriteTokens`, `outputTokens` (holds `thoughtTokens`), `totalTokens`; plus `usage_update` notices with `used` and `size` (1,048,576).
  - With fs and terminal advertised, no `session/request_permission` arrived in three more runs (new file, shell command, edit of an existing file). The cause is the owner's agy PreToolUse hook (`~/.gemini/config/hooks.json`, `agy_guard.py`): it denied `write_file` and the shell command (`tool_call_update` `failed`, "tool call denied by pre-tool hook") and allowed the edit, which agy made in `default` mode without asking. agy never called the client's `fs/*` or `terminal/*`. So the relay and a pending request at `session/cancel` are **not tested**; the hook was left as it is.

## S-12 Show soldier reports the way Claude Code shows a session's message (2026-12-05, the owner to orch-96)

The owner asked whether Shadow Army could use Claude Code's own cross-session messages (`SendMessage`, shown as "Message from @w458-m2-s6-spike: ... (ctrl+o to expand)").

- **Not as the channel:** only Claude Code has that inbox (codex, grok and agy do not), and a message sent straight between sessions would skip the post office's log, claims and guard. Briefs and reports keep crossing through the post office (MSG-1, HOST-10).
- **Yes as the look:** in the mod's screens (M5, and the v2.1 feed in M7), show each soldier's report or message to the Monarch as one line, "Message from @<soldier>: <first line>", expandable to the whole text with the same key Claude Code uses (ctrl+o), using the mod's own surfaces.
- **Recommended:** adopt it as a design note for M5's screens; no spec change before M5 starts.
- **Can be undone:** yes, inside the repository.
- **Status:** approved by the owner, 2026-12-05 ("yes add"). Waits for M5.

## S-11 A claude background task that never reports (2026-12-04, w383-fix183 for orch-89)

From review 215 C3 on #183. PO-8 holds a turn until each background task reports, "at the latest at the CLI's own time limit for background work". claude's background shells have no such limit, so a task that never reports (`npm run dev`, a watcher) holds the turn until the owner stops it. A stopped task stays open, because `stop_task` isn't wired yet, so every later turn holds again and is interrupted with "nothing is applied" until the CLI restarts.

- **Options:** A: wire `stop_task` in `src/v2/claude.ts` so the owner's stop (MSG-9) ends each open task, which PO-8 already asks for. B: add our own limit for a held turn, which needs a spec number and a D-number. C: keep it as it is; the stop line names the open tasks.
- **Recommended:** A. It is what PO-8 says, and it adds no limit of our own. B only if a never-ending task should end the turn without the owner.
- **Can be undone:** yes, inside the repository. A is a build task for `claude.ts` (not in #183's files).
- **Status:** orch-89 chose A (2026-12-04): a later build task for `claude.ts`, queued after T6; #183 records it as a build note.

## S-10 The Ink app beside a post office the mod already runs (2026-12-04, orch-85)

- **Question:** the post office has one owner (`.shadow/v2/post-office.lock`). The live Ink app (plan `.shadow/v2-tools/tasks/ink-live-plan.md`) runs its own office through `OfficeClient`. When the Claude Code mod already holds the office, should the Ink app watch it?
- **Options:** A: the Ink app says the office is running and exits (or runs `--fixtures`). B: add a read-only event tap to the office (a new surface: a second reader of the event stream, with no commands).
- **Recommended:** A now; B only if the owner wants both views at once.
- **Status:** A is being built (T3, `w354-ink-source`). B waits for the owner.

## S-9 The v2.1 Ink UI: which design, where Ink runs, and when (2026-11-25, w125 for orch-44)

From the brief `ui-v21-start.md`. v2.0's spec lists "a full-screen Ink shell" as a non-goal (section 1). That binds v2.0, not v2.1, but v2.1 still needs a D-number for each spec change below.

- **What the evidence says:**
  - **Margin is already v2.0.** Appendix C marks Margin "adopted in v0.5, as the default". Its parts are VIS-1, HOST-3, HOST-11 and HOST-15, so none of them is new. Margin lives in Claude's transcript, which only the mod can draw. An Ink app can't show it.
  - **Ink can't run inside the mod.** In Claude Code's mod API (checked on 2.1.332), the hooks module runs "with no DOM and no Node". It draws only the host's own `Box`, `Text` and `Button` from `$.ui.resolve(e)`. Ink needs Node's stdout and its own layout. If Ink's output were pasted into a `Text`, the host would no longer reflow it, give it focus or handle its buttons' hotkeys (HOST-5).
  - **Only the mod can read the post office's events.** Its events go out only over its standard output, to the mod that started it (section 3). `OfficeEvent` is `{ soldier?, type: string, data: unknown }`, so its payloads are untyped. The PO-1 lock refuses a second post office, such as `sa live`'s, while the mod's army runs.
- **1. Which design. Recommendation: War Table, built from the parts every design shares.** War Table is "held, until a pane can take the whole width, which only Claude Code can give". A standalone app has the whole terminal, so it can show War Table. Timeline comes next, once there is one ordered event log (Appendix C). The first slice, the strip (HOST-6) and the pane header (HOST-4), is the same in Margin and War Table, so it doesn't wait on this answer. Its fixtures and snapshots follow `d5.txt`'s strip and header.
- **2. Where Ink runs. Recommendation: (b) a standalone full-screen Ink app.** Option (a) is ruled out above. The view model and its plain-text layout stay free of Ink and the mod. That way the mod (M5) and the Ink app draw from one model, and the two can't drift apart.
- **3. When. Recommendation: build with fixtures now, and connect after M1b.** The connection needs three things:
  - the M1b stack merged, which brings the post office's server and its events;
  - a spec change: a read-only event feed for a local viewer, with its own credential that allows nothing else. Without it the app sees no events while the mod runs;
  - typed event payloads (PO-5) and usage (OBS-3).
  Until then the app takes typed fixtures only. It makes no post office calls and spawns no process.
- **Can be undone:** yes. The new files under `src/v21/ui/` can be deleted without touching anything else, and the spec doesn't change until the owner gives a D-number.
- **Status:** the owner answered all three on 2026-11-25, each with the recommendation: 1, War Table; 2, a standalone full-screen Ink app; 3, fixtures now, connecting after M1b. The owner approved both spec changes as D-40 (v2.1 lifts the "full-screen Ink shell" non-goal) and D-41 (a read-only viewer feed), "yes to both"; the spec edit is a queued task. The first slice, the view model, the strip and the pane header, goes to a fresh worker (the brief's `## Left`).

## S-8 Refusals in the minute a shutdown cuts short (2026-11-25, orch-31)

From w76's fix of #126 C5 and #130 C2. The server counts refused commands and writes one count per minute. Codex asked that shutdown not write an early count, so the refusals in the last, partial minute are now never written.

- **Options:** A, leave it; the last partial minute goes unreported. B, at shutdown, write that minute's count once, marked `partial: true`, so every refusal is counted and no full-minute count comes early.
- **Recommendation: B.** The refusal log is an audit record. A gap at shutdown is exactly where a misbehaving caller would end up, and the `partial` mark keeps the once-a-minute rule for full minutes. Can be undone; inside the repo.
- **Status:** going ahead as a build note after reviews 6 to 9's fixes are re-reviewed, so the fix round does not change shape under Codex.

## S-7 Combined bases for M1b tasks while Codex's queue waits (2026-11-24, orch-14)

Codex has reviewed none of the M1b PRs (#105 to #123), and every M1b task still to build needs two or more of them. M1b-15 needs #110 and #105; M1b-22 needs #107, #113 and #112.

- **Options:** A, wait until Codex merges the dependencies into `claude/63-m1b`; B, push a base branch per task, `claude/63-m1b-base-<task>`, that merges the dependency PRs' heads with merge commits, and open the task PR into it.
- **Recommendation: B.** Workers keep going while the review queue waits, and each task PR's diff stays its own work. When the dependencies merge, the task PR is retargeted to `claude/63-m1b` and its diff does not change. If Codex changes a dependency PR, its new head is merged into the base branch (merge commit, V13). The cost is rework if a dependency's API changes in review. Can be undone; deleting the base branches afterwards needs the owner's yes.
- **Status:** going ahead. `claude/63-m1b-base-linux-driver` (M1b-15, w41) and `claude/63-m1b-base-server-wiring` (M1b-22, w42).

## S-6 Two M1a stand-ins that M1b keeps (2026-11-23, orch-7)

From w20's plan (`.shadow/v2-tools/tasks/w20-m1b-plan-report.md`, blockers B1 and B2).

- **B1, `/send` opens a session.** WSP-11 says only `sa live` opens one in M1, but M1a's `/send` does. Options: A, remove it in M1b (the prototype loses it until M3's HOST-10); B, keep it as a listed stand-in until HOST-10. **Recommendation: B.** Prototype first (D-39): the owner's live run drives the slice through `/send`. Tasks M1b-28 and M1b-29 keep the path and name it a stand-in. Can be undone.
- **B2, the write path.** M1a's write path (v1 worktree, claims, apply) stands in for WSP-1 and WSP-2, which are M6; no M1 requirement replaces it. **Recommendation:** keep it, with its git calls moved onto harness git in M1b-26. Can be undone.
- **Status:** going ahead on both.

## S-5 Where M1b's branches start and land (2026-11-23, orch-7)

M1a is 16 unmerged draft PRs (#89 to #104), and its run branch `claude/63-m1a-integrate` has no PR.

- **Options:** A, base M1b on `main` (waits for 16 unreviewed PRs); B, stack on single M1a PRs (16 bases and V14 retarget churn); C, target `claude/63-m1a-integrate` (mixes M1b into the owner's live-run head); D, a new integration branch.
- **Recommendation: D.** `claude/63-m1b`, cut from `claude/63-m1a-integrate` at `2b78df6`. Each task branches from it, and its draft PR targets it. The orchestrator merges a task PR into it with a merge commit only once Codex approves it at its head (RUNBOOK 0.2). Until then, a task that needs an unmerged one branches from that task's branch, and its PR is based there (V14, as M1a's stacks were); a task that needs two takes the second by a merge commit and names it in `Tracking:`. Codex fixes to M1a land on their M1a PRs, then reach M1b by merging `claude/63-m1a-integrate` into `claude/63-m1b`, never by rebase. Codex reviews each task PR on its own diff. M1b reaches `main` through one merge-only PR, `claude/63-m1b` → `main`, after M1a merges. That PR is far over V6 and needs the owner's `Size exception` before it opens (w20's B9).
- **Can be undone:** yes, it is one branch.
- **Status:** going ahead. `claude/63-m1b` was pushed at `2b78df6`. Wave 1 started: w21 (M1b-2), w22 (M1b-1), w23 (M1b-6).

## S-3 How #75's ported code reaches review (2026-11-23, orch-1)

- **Question:** T4 (`.shadow/v2-tools/tasks/T4-report.md`) found the slice can keep most of #75's code: the post office, the claude channel, the server, the client, the lease and the logs, at 92 to 100% line coverage. That base is about 3,300 lines without tests. V6 allows 400 lines per PR. How should it reach Codex?
- **Options:**
  - A: one PR for the base, with a V6 size exception in the owner's words. The code was already written and reviewed on #75.
  - B: a stack of PRs of at most 400 lines each, about 12 to 15 of them.
- **Recommended:** A. It is a port of reviewed code, a stack of 15 adds PR overhead without making review easier, and Codex can review it against #75. It needs the owner's words (CLAUDE.md, V6), so it **waits for the owner**.
- **Meanwhile:** worker `w4-port-transport` (task B1) ports the base on `claude/63-m1a-transport` from `main` in commits of V6 size and opens no PR. Either option can be cut from those commits afterwards.
- **Also decided (can be undone, inside the repository):**
  - CI keeps all three operating systems. Windows-only containment tests skip elsewhere with a "Not tested" note (D-34). The 85% coverage threshold is not lowered. A file is excluded only if it runs only as a subprocess, with a reason in the config.
  - The Linux and macOS containment helper (`native/process-supervisor.c`) is left out of M1a.
  - #75's roster edits (T4's B6) stay out of the slice.
- **Risk:** if S-1's T3 Code trial passes, B1 and the mod (B2) become throwaway; B3 and B4 (claims, audit, guard, apply) do not. B1 is still the shortest way to a prototype the owner can watch.
- **B1's result:** 19 commits on `claude/63-m1a-transport` (head `2ab8925`), each within V6, 3,309 lines in 30 files. Locally on Windows: `tsc` passes, 457 tests pass and 4 skip, and line coverage is 91.51% with the threshold kept at 85. `processTree.ts` is now Windows-only, so it is excluded from coverage on Linux and macOS only; orch-1 accepted that.
- **CI is off:** the CI, PR format and mac probes workflows are all `disabled_manually` on GitHub, so CI and the PR-format check can't run, even by hand. Local runs are the only evidence until the owner turns them back on. Turning them on is the owner's call.
- **Status:** answered by the owner, 2026-11-23: "for B1 do whatever is easier (we dont want merge conflicts)". B1 is one draft PR, #95, under a V6 size exception in those words; the slice's stacks sit on its branch, so nothing has to be rebased.

## S-2 Who builds the M1 slice (2026-11-23, session 25)

- **Question:** who builds the slice? PR #75 is Codex's M1 draft:
  - paused since 2026-10-13 at `04ab953`;
  - CI red on coverage (68 to 73% against 85%);
  - written against spec v0.6.

  Codex works only when the owner runs it.
- **Options:**
  - A: Codex resumes #75, cut down to the slice.
  - B: Claude workers build the slice on a new branch from `main`, reusing #75's code where it fits, and Codex reviews the PRs.
  - C: both, split by files.
- **Recommended:** B. The work moves without waiting for Codex runs, and Codex stays the cross-model reviewer (CLAUDE.md). #75 stays open as a reference until Codex or the owner closes it.
- **Can be undone:** yes; it is a new branch.
- **Status:** going ahead with B after task T4 in `handoffs/LATEST.md`.

## S-1 Build on T3 Code instead of our own post office? (2026-11-23, session 25)

- **Question:** T3 Code (MIT, github.com/pingdotgg/t3code, about 74k stars, daily releases) may make our own post office unnecessary. The source audit is second-brain note `c6c9cf8e`.
  - **It already has:** live sessions for claude, codex, grok and agy, with stop, queue and steer; context meters; delegation across vendors; and an MCP server that a Claude Code session can drive.
  - **It lacks:** routing policy, the hard rules, claims, the claim audit, the checkout guard, throwaway snapshots and apply.
- **Options:**
  - A: keep building our post office.
  - B: a one-week trial, then decide. Install T3 Code, connect the Monarch over MCP, and run one real task. Measure the token cost: it injects about 12 KB of instructions and a 95-tool MCP server into every thread. Check Windows, where its own Windows test lane says nothing passes yet, and check agy.
  - C: pivot now to a thin policy layer on T3.
- **Recommended:** B. If T3 passes, Shadow Army becomes the policy layer (v1's router, claims, audit, guard and apply) and the post office stops. If it fails, the measured reasons sharpen our own design.
- **Can be undone:** yes. But installing T3 Code on this machine is outside the repository, so it **waits for the owner**.
- **Status:** declined by the owner, 2026-11-23: "s-1 we are not downlaoding t3". We build our own post office.

## S-4 Where the checks run (2026-11-23, the owner)

- **Decision (the owner):** "we will only do Local CI windows is all we are working for, forget mac, if linux tests if you can create the ci iniside of wsl and then run in that enviroment do that".
- **What follows:** GitHub's workflows stay off. `w10-local-ci` builds `npm run ci:local`: Windows, then Linux inside WSL Ubuntu. macOS is dropped, so the spec's "Not tested: macOS" notes stand. PR `Validation:` lines quote the script's output.
- **Status:** in progress (`w10-local-ci`).
