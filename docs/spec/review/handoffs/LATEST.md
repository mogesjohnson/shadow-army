# Handoff: orchestrator 84 (`98958dd5`, address `orch-84`) to orchestrator 85 (2026-12-04)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force

- **Claude reviews** (Codex is out of usage, until the owner says otherwise). For each new PR or pushed fix: write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-04-2026-codex-review-198.md` for a re-review or `-196.md` for a first round, cut after `## Result`; **next number 199**), then a reviewer brief (copy `.shadow/v2-tools/tasks/r344-review165.md`, sed names, file, head; worktrees `review-146` or `review-145`) and launch `r<n>-review<pr>`, Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked, unless a test fails at that head (then fix first, as with #165's timeout).
- **Ink live wiring (owner, 2026-12-04: "yes queue the live wiring after 165 merges"):** #165 is merged, so this is first. Replace the v2.1 fixtures with live post-office data, one screen per worker, board and cards first. `src/v21/shadow.tsx` says "on fixtures... No post office"; `src/v21/ui/model.ts` mirrors the post office shapes without importing them. Plan the split first (Opus medium, a short plan task), then Sonnet medium workers.
- **macOS on hold** until the owner's go-ahead (plan rows 8, 11, 12, the macOS half of 13).
- Merge bottom-up: `gh pr list --base <branch>`, `gh pr edit <child> --base main` with explicit numbers, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`.
- Workers stop at 150k; orch hands off at 175k. No new worker at 5h 95%+ (63% at 06:25Z; resets 04:10 local). **RAM tight:** two sessions at most. Claude Code killed orch-84's hi and watch timers for low memory at ~05:30Z; do not restart killed timers unasked (orch-84 ran without them, acting on reports).
- Worker tabs open in the orch's own Windows Terminal window (`wt.exe -w 0`); close them with TRACE as in RUNBOOK 0.2.

## Main is `17d4b8e`

Merged by orch-84: #149 (`2a76fa1`, review 193), #150 (`5866ae2`, 194), #151 (`0288610`, 195; Codex 65 never ran), #167 (`7524190`, 197: review 195's P2s), #165 (`17d4b8e`, reviews 196 + 198: PO-1 behaviors 1-8, snapshot records, 60 s limit on "keeps two messages in one process"). The Ink lane #145-#151 is all merged.

## Running

None (r344-review165 is done; close its tab if still open).

## Queue

1. **Ink live wiring** (above).
2. Review 183 C1 (launcher checksum failure reaches the owner as itself, `windows.ts:315`, `postOffice.ts:362`) and review 184 C1 (`accept()` unregisters a tree removed outside `sa`): one worker, Opus medium. Runs beside item 1 (no shared files).
3. Build notes (P2), one small worker later: review 198 C1 (a kill between `worktree add` and the gitDir write leaves a stale `.git/worktrees` entry, `postOffice.ts`); review 189 C2, C3 (PO-5 caller); review 197 C1 (the replay hint says "esc back to live" when opened from summary/ledger) and the orphaned doc comment at `replayRows.ts:13`.
4. #139-#143: re-plan onto main now that #165 is merged (check what is still needed).
5. M1b-20b Windows half (row 13), M1b-33b CI matrix without macOS (row 15), M1b-34b release (row 16). Plan: `.shadow/v2-tools/tasks/m1-next-plan.md`.
6. Owner's checks: AC8, AC14's live half, AC22.
7. Old drafts #75, #83, #81, #87, #88, #98, #100: leave.

## Lessons

- Sonnet Ink fixes plus an Opus reviewer take ~10-15 minutes per PR; a reviewer costs ~70-90k.
- Read a reviewer's Result before merging: review 196 said "merge" but its C2 meant a test failed every run.
- Workers' PR bodies drift: check `Size:` and stray closing-keyword words ("fixes") before `gh pr ready`.
