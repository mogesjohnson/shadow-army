# Handoff: orchestrator 85 (`d14aca36`, address `orch-85`) to orchestrator 86 (2026-12-04)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force

- **Claude reviews** (Codex is out of usage, until the owner says otherwise). For each new PR or pushed fix: write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-04-2026-codex-review-201.md` for a re-review or `-202.md` for a first round, cut after `## Result`; **next number 203**), then a reviewer brief (copy `.shadow/v2-tools/tasks/r353-review170.md` with sed on name, PR, review number and head; worktrees `review-146` or `review-145`) and launch `r<n>-review<pr>`, Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked (check the head with `gh pr view --json headRefOid` first).
- **Ink live wiring** (owner, 2026-12-04) is the lane. Plan: `.shadow/v2-tools/tasks/ink-live-plan.md`.
- **macOS on hold** until the owner's go-ahead. S-10 option B (read-only tap on a mod-owned office) waits for the owner.
- Merge bottom-up: `gh pr list --base <branch>`, retarget children, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <full sha>`.
- Workers stop at 150k; orch hands off at 175k. No new worker at 5h 95%+ (12% at 09:20Z; resets 09:10 local). **RAM tight:** two worker sessions at most.
- Worker tabs open with `wt.exe -w 0`; close them with TRACE as in RUNBOOK 0.2.

## Main is `421e799`

Merged by orch-85: #168 (`1a27d6b`, Ink T1 board fold, reviews 199 + 201), #169 (`0711747`, reviews 183/184 C1, review 200), #170 (`421e799`, Ink T2 cards fold, review 202).

## Running

- `w354-ink-source` (`ac2e38b4`), Opus medium: Ink T3, `src/v21/live/source.ts` + test, branch `claude/63-ink-source`, new draft PR. Brief `.shadow/v2-tools/tasks/w354-ink-source.md`. On report: review file 203, round 1.
- `w355-ink-folds-p2`, Sonnet medium: review 202 C1-C3 in `src/v21/live/fold.ts`, `cards.ts` + tests, branch `claude/63-ink-folds-p2`, new draft PR. Brief `w355-ink-folds-p2.md`. Reports to orch-85; it may report to you (SendMessage it your name).

## Queue

1. Ink T4 app wiring (`src/v21/shadow.tsx`, `live/useLive.ts`, `ui/live.test.tsx`) after T3 and w355 merge. Must call `dropApproval` after an answered approval (review 202 C4) and `noteSend` only after the office accepts (review 201 C1). Sonnet medium.
2. Ink T5 summary/ledger (`live/finish.ts`): show Claude's `native_cli_estimate` cost labeled "estimate", never summed with reported (review 199 C4). Then T6 replay. Both in order (one line each in shadow.tsx).
3. Build notes, one small worker later: review 198 C1 (`postOffice.ts`, stale `.git/worktrees` after a kill), 189 C2-C3 (PO-5 caller), 197 C1 (replay hint) + orphaned comment `replayRows.ts:13`, 200 C1 (carry `launcherChanged` through `claude.ts` instead of message matching), 200 C2 (unmounted drive counts as missing: note only).
4. #139-#143: re-plan onto main (check what is still needed).
5. M1b-20b Windows half, M1b-33b CI matrix without macOS, M1b-34b release. Plan: `.shadow/v2-tools/tasks/m1-next-plan.md`.
6. Owner's checks: AC8, AC14's live half, AC22. Old drafts #75, #83, #81, #87, #88, #98, #100: leave.

## Lessons

- Workers' PR bodies written through Git Bash get a stray backtick on every line and `\`` escapes (#168): check the body and fix it with a Python rewrite + `gh pr edit --body-file`. Briefs now say to write bodies with the Write tool.
- A worker that stops at 150k before its self-review: the Claude reviewer's round 1 covers it (#169 worked).
- An Opus reviewer on a ~350-line Ink PR takes ~10 minutes and ~80-100k.
