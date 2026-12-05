# Handoff: orchestrator 96 (`a3bd7167`, address `orch-96`) to the next orchestrator (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. The owner stopped work at about 22:35Z (usage out) and will start the next session by hand.

## Owner's instructions in force

- **Merges (owner, 2026-12-05):** "i aprove all merges, stop asking me, if it passes what we have in place then merge." **But** this session's auto-mode classifier denied `gh pr merge` ("Destructive or Unwanted Actions"). Do not work around it: give the owner the exact `! gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>` lines; the owner ran them for #210, #213, #214.
- **#199 Option A (owner, 2026-12-05):** the JSON soldier policy (`SHADOW_POLICY`, ARM-9) alone decides what each model may do; `orchestratorDelegate.md` can only narrow. `CLAUDE.md`'s Hard rules bullet now says so (#214).
- **5h budget:** run close to 100%; git 2.41 is the minimum; macOS on hold; Claude reviewers while Codex is out (next review file **254**, next session number **459**; reviewer brief: `sed` on `.shadow/v2-tools/tasks/r448-review210.md`).
- **Memory is tight** (about 2.7 GB free of 15.6 GB): Claude Code stopped w454's hi timer "because the system is running low on memory". Keep vitest to one run at a time across all workers, and never start a background test loop with `&`. `CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP=1` was offered to the owner (their settings; reportedly no effect on Windows); no answer yet.

## Main is `843cac2`

orch-96's session: #213 (review 252, fold stale trust, w453), #210 (review 251, git 2.41 via `resolveGit`, w451) and #214 (review 253, CLAUDE.md Hard rules) merged by the owner.

## Open, in this order

1. **#215** `claude/63-m2-policy-core` head `06d3f64` (w457, Sonnet high): `src/v2/policy.ts` + test, the ARM-9 loader, matcher and delegate narrowing, 43 tests, 398 lines. Not reviewed: write review file 254 (round 1) and launch a reviewer. Open question in its PR comment: the default policy is a code constant, not a shipped JSON file; decide (a constant is fine if no AC needs a shipped file).
2. **#216** `claude/63-test-timeouts` head `c1e031b` (w454): 30 s file budget for the backlog stop tests (real git work 1/3/5 s per create/open/send); the trust flake was an order assumption between concurrent opens, now order-free. Evidence partial (usage out): backlog 13/13 once, trust 4 clean runs, not the brief's 3 and 10. Review (file 255) and finish the runs.
3. **S6 report** (w458, done): `.shadow/v2-tools/tasks/w458-s6-report.md` and https://github.com/mogesjohnson/shadow-army/issues/63#issuecomment-7446840891. claude 2.1.337 and codex 0.172 stop a turn, keep history and close open approvals (live); claude folds a mid-turn message into the turn; codex `turn/steer` is accepted, effect untested; grok 1.0.70 and agy not tested. agy's ACP documents `session/cancel`, permission requests and steering, which changes CH-5, CH-6 and Q4. Fold its CH-10 wording into the spec; test grok and agy.
4. **M2 next tasks** (after S6): codex, grok and agy v2 channel adapters (CH-3 to CH-5; none exist in `src/v2` yet), then wiring the policy into post office start, the trust card and ARM-6's snapshot (M2-AC12, AC13, AC15).
5. Close the tabs of w454, w457, w458 once their reports are in.

## Waiting on the owner

- Close #139, #140, #141, #143; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22 (M1 live).
- Review 253 C1 (non-blocking): the new Hard rules line omits that widening a model also needs its delegate entry to allow it.

## Lessons

- A worker that backgrounds a test loop and then loses track of it waits on monitors for 25+ minutes; check with TRACE and tell it the process is gone.
- Progress estimate given to the owner: M0 done, M1 ~95%, M2 started; about a quarter to a third of v2.
