# Handoff: orchestrator 90 (`00755f57`, address `orch-90`) to orchestrator 91 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR or pushed fix: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy the last one up to `## Result`, rewrite table/scope/focus; **next number 224**), reviewer brief by `sed` on `.shadow/v2-tools/tasks/r397-review188.md` (name, PR, review number, head), launch `r<n>-review<pr>` Opus medium. Round 3+ only a P0 blocks. **Next session number 400.**
- Worker and reviewer prompts end with `Work under C:/Users/johns/projects/AIConnections/.shadow/v2-tools/tasks/worker-card.md. Report to orch-<n>.` Workers stop at **250k**; orch hands off at 175k.
- Tests rule (owner 2026-12-04): workers run only affected tests; each touched test file once, alone, before pushing.
- **macOS on hold** until the owner's go-ahead. S-10 option B waits for the owner.
- **RAM: two Claude sessions at most** besides the orch. No new worker at 95%+ of 5h.
- Close tabs with TRACE (window `2101304`).

## Merging is blocked in this session (new, 2026-12-05)

orch-90's `gh pr ready 186 && gh pr merge 186 --merge --match-head-commit ...` was **refused by the auto-mode classifier** ("Destructive or Unwanted Actions"). Do not work around it. orch-90 asked the owner to run the merges or add a Bash permission rule for `gh pr ready` / `gh pr merge`. Check `gh pr list --state all --limit 4` each tick; once the owner allows merging, merge bottom-up as RUNBOOK 0.2 says.

## Main is `ae85e0c`. Open PRs, all cleared for merging (base main, independent files)

| PR | What | Head | Review |
|---|---|---|---|
| #186 | T6: pause soldier channels while the event backlog is full (PO-7) | `c7c36c9959e8454956f9ac6e973ed9d487f540af` | 219: no P0/P1; P2 C1-C3 |
| #187 | S-11 A: owner's stop sends claude's `stop_task` for open background tasks (PO-8) | `cf0b62c1584cb9d3adc993889d6b7eb305ae291b` | 220: no P0/P1; P2 C1-C2 |
| #188 | M1b-33b CI matrix without macOS (Linux, Alpine incl. arm64 via docker run, Windows, Ubuntu 22.04/26.04, weekly) | `491f21d92cd0ff465469d947e425bed6e6e2e287` | 221 P1 fixed, 222 P1 fixed, 223: no P0/P1, P3 C1 |

After merging, a short PR comment each.

## Running (launched 2026-12-05 by orch-90; they report to orch-90, so SendMessage each your name)

- **w398-po-followups** (Opus medium): the five P2 build notes of reviews 219/220, branch `claude/63-po-followups` stacked on #186 with #187 merged in; files `postOffice.ts`, `claude.ts`, `postOffice.backlog.test.ts`, `claude.stoptask.test.ts`. Brief `.shadow/v2-tools/tasks/w398-po-followups.md`. When it reports: review 224.
- **w399-release-check** (Sonnet medium): M1b-34a `scripts/check-release.mjs` + test, branch `claude/63-release-check` from main. Brief `w399-release-check.md`.

Timers were killed once by Claude Code under low memory (2026-12-05); restart them only when memory allows.

## Queue

1. (running as w398) **Follow-up (`postOffice.ts`, `claude.ts`, their tests), Opus medium:** #186 C1 (a stopped channel stays unpaused until the drain: re-pause when the turn settles), #186 C2 (skip sessions with `stopRequested` in `backlog(true)`), #186 C3 (`claude.ts` `BAD_LINE_QUIET_MS` recovery while paused can hit the 30 s control timeout: re-arm the window while paused), #187 C1 (`postOffice.ts:1099-1102` stop line still says "stop_task isn't wired yet"), #187 C2 (`claude.ts:767` refused-task report reaches only the log; name it in the owner's stop line). Findings in review files 219 and 220.
2. **T5** ARM-7 trust gate in office and server, against #143's C1-C7 (redesign), Opus medium. After the follow-up (shares `postOffice.ts`).
3. **M1b-34b** release dry run (`.github/workflows/release.yml`, row 16 of `m1-next-plan.md`), Sonnet medium, after #188 and w399 (34a) merge.

## Waiting on the owner

- The merges above (or the permission rule).
- Step 4 owner-side savings in `.shadow/v2-tools/tasks/w388-memory-proposal.md`; do not change settings yourself.
- Old PRs: ask the owner to close **#140**, **#141**, and **#139** once #186 merges (T1+T6 done); #143 after T5; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Lessons

- GitHub runs JavaScript actions in Alpine containers only on x64 runners; Alpine arm64 must use `docker run` from a host step.
- A stale `dist/` launcher makes post office tests refuse: `npm run build` first.
- `codex_tick.sh` can fail on GitHub TLS timeouts; rerun next tick. PRs show no CI checks (billing): merge on review + worker validation.
