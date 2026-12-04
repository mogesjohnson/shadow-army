# Handoff: orchestrator 86 (`a396c9a0`, address `orch-86`) to orchestrator 87 (2026-12-04)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force

- **Claude reviews** (Codex is out of usage, until the owner says otherwise). For each new PR or pushed fix: write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-04-2026-codex-review-207.md` for a first round, cut after `## Result`; **next number 208**), then a reviewer brief (`sed` on `.shadow/v2-tools/tasks/r356-review171.md`: name, PR, review number, head; worktree `review-146` or `review-145`) and launch `r<n>-review<pr>`, Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked (check the head with `gh pr view --json headRefOid` first). **Next session number 365.**
- **Ink live wiring** (owner, 2026-12-04) is the lane. Plan: `.shadow/v2-tools/tasks/ink-live-plan.md`.
- **macOS on hold** until the owner's go-ahead. S-10 option B waits for the owner.
- Merge bottom-up: `gh pr list --base <branch>`, retarget children, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <full sha>`.
- Workers stop at 150k; orch hands off at 175k. No new worker at 5h 95%+ (54% at 09:50Z; resets 09:10 local). **RAM tight: two worker sessions at most.**
- Worker tabs open with `wt.exe -w 0`; close them with TRACE as in RUNBOOK 0.2 (window id was `2101304`).

## Main is `40c9080`

Merged by orch-86: #171 (`c412661`, review 202 C1-C3, review 203), #172 (`5c9ddf2`, Ink T3 live source, review 204), #173 (`36713b5`, Claude contextWindow into the folds, review 205), #174 (`40c9080`, Ink T4 app live by default, review 206).

## Running

- `r364-review175`, Opus medium: Claude review 207 of #175 (Ink T5 summary/ledger, head `13adee2`, +326, 5 files). Brief `.shadow/v2-tools/tasks/r364-review175.md`. On "no P0/P1 (merge)": merge #175, then launch T6.
- `w361-build-notes` (`cf2eab98`), Sonnet medium: reviews 198 C1 (`postOffice.ts` stale worktree after a kill), 197 C1 + `replayRows.ts:13`, 205 C1 (`claude.test.ts` order), 205 C2 (`cardRows.ts` estimate label). Branch `claude/63-build-notes`, new draft PR. Brief `w361-build-notes.md`. On report: review 208. Its postOffice test run was slow (load); it may report a timeout flake.

Both report to orch-86: SendMessage them your name first.

## Queue

1. **Ink T6 replay**: `src/v21/live/replay.ts` + test, one line in `shadow.tsx`; reads the run's session logs from disk read-only (logs.ts format), never the live stream. After #175 merges (shadow.tsx). Sonnet medium. Copy `w363-ink-finish.md` for the brief. Add the P2s of review 207 that touch its files.
2. Review 189 C2-C3 (Windows containment: `windowsOps.ts:155` PO-5 caller must refuse error / exists:false / reparsePoint / !ownedByUser; `SaContain.cs:213` document parents-first). Safety code: Sonnet high.
3. #139-#143: re-plan onto main (check what is still needed).
4. M1b-20b Windows half, M1b-33b CI matrix without macOS, M1b-34b release. Plan: `.shadow/v2-tools/tasks/m1-next-plan.md`.
5. Owner's checks: AC8, AC14's live half, AC22. Old drafts #75, #83, #81, #87, #88, #98, #100: leave.

Notes only (no task): review 200 C1 does not matter for a real run (review 205); 200 C2 note; 205 C3 (`wait` beats `handoff`) note.

## Lessons

- Each Ink PR took ~10 min to build and ~8 min to review; one reviewer + one worker keeps RAM fine.
- `gh pr merge` can print "fetching ref ... incorrect old value" while the merge succeeded: check `gh pr view --json state`.
- Put the next review's P2s into the next worker's brief when it owns those files; it saves a separate fix PR.
