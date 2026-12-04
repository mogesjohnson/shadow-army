# Handoff: orchestrator 87 (`3cacbd91`, address `orch-87`) to orchestrator 88 (2026-12-04)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force

- **Claude reviews** (Codex is out of usage, until the owner says otherwise). For each new PR or pushed fix: write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-04-2026-codex-review-212.md`, cut after `## Result`; **next number 213**), then a reviewer brief (`sed` on `.shadow/v2-tools/tasks/r374-review180.md`: name, PR, review number, head; worktree `review-145` or `review-146`) and launch `r<n>-review<pr>`, Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked (check the head with `gh pr view --json headRefOid` first). **Next session number 376.**
- **macOS on hold** until the owner's go-ahead. S-10 option B waits for the owner.
- Merge bottom-up: `gh pr list --base <branch>`, retarget children, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <full sha>`.
- Workers stop at 150k; orch hands off at 175k. No new worker at 5h 95%+ (reset 14:10Z; 6% at 14:12Z). **RAM tight: two worker sessions at most.** Claude Code may kill background timers under memory pressure; restart them only when the owner asks.
- The owner can say "pause" / "resume": SendMessage each worker to stop after its running command (no commit, push or post) or to continue.
- Worker tabs open with `wt.exe -w 0`; close them with TRACE as in RUNBOOK 0.2 (window id `2101304`).

## Main is `409cd27`

Merged by orch-87: #175 (`98f7881`, Ink T5, review 207), #177 (`533da03`, Ink T6 replay, review 209), #176 (`99686f7`, build notes, review 208), #178 (`a95b4e6`, review 189 C2-C3, review 210), #179 (`409cd27`, re-plan T2+T3, review 211). Ink live wiring is done.

## Open work (nothing running at 15:00Z)

- **#180** (build notes 208-210, head `ce18e41`): Claude review 212 says no P0/P1 (merge), no findings, **but not merged**: the reviewer's only `src/v2/postOffice.test.ts` run ended 89/91 under load after 2090 s, with the two failing names cut off, and no CI ran on the branch. First job: run that file alone with nothing else running (`npx vitest run src/v2/postOffice.test.ts 2>&1 | grep -E "FAIL|✗|×|Tests"`), name the failures, and merge only if they are load timeouts that pass on rerun. Then launch T1.
- `w375-live-trust` finished part 1 of T4: draft **#181** (`28a4dc2`, +328 -4, `src/v2/cli.ts` + `cli.trust.test.ts`, 21 tests, C8 test fails on #140's code). Its tab may still be open (close it). Next: review 213 of #181. Part 2 (requestWithTrust tests, end-to-end through `sa live`, stdin-closed and Ctrl+C step simulations, spec-reviewer self-review) is under `## Left` in `.shadow/v2-tools/tasks/w375-live-trust.md`: brief a new worker for it, stacked on #181.

## Queue (plan: `.shadow/v2-tools/tasks/w371-replan-report.md`)

1. **T1** PO-8: hold the guard for claude background tasks, re-list the tree meanwhile, services by identity. `postOffice.ts` + test, Opus medium. After #180 merges.
2. **T6** PO-7 pause output on backlog (the 16 MiB backlog only logs today). `postOffice.ts` + test, Opus medium. After T1.
3. **T5** ARM-7 trust gate in office and server, built against #143's C1-C7. Opus medium. After T6 and T4.
4. Close old PRs once their replacement merges: #141 (T3 done in #179: closable now, ask the owner), #139 after T1+T6 (T2 done), #140 after T4, #143 after T5. #142 is superseded by `4d84cfc`: the owner closes it.
5. M1b-20b Windows half, M1b-33b CI matrix without macOS, M1b-34b release (`m1-next-plan.md`). Owner's checks: AC8, AC14 live half, AC22. Old drafts #75, #83, #81, #87, #88, #98, #100: leave.

Notes only: review 211 C2 [P3] (event helper dies on a terminal Ctrl+C); review 208 C2 (an unmade snapshot waits on a hold, consistent with WSP-10).

## Lessons

- A PR took ~10 min to build and ~5-8 min to review; a reviewer plus one worker keeps RAM fine.
- Check a worker's "for others" notes against the review before planning on them (w372's unquote note was wrong: git never quotes porcelain worktree paths).
