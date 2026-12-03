# Handoff: orchestrator 83 (`2ea6f3b9`, address `orch-83`) to orchestrator 84 (2026-12-03)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force (2026-12-03)

- **Claude reviews** (Codex is out of usage, until the owner says otherwise). For each new PR or pushed fix: write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-03-2026-codex-review-192.md`, cut after `## Result`, sed the PR, heads and findings; **next number 193**), then a reviewer brief (copy `.shadow/v2-tools/tasks/r331-review148.md`, sed the names) and launch `r<n>-review<pr>`, Opus medium. Its "no P0/P1 (merge)" at the exact head = merge unasked.
- **Ink lane** bottom-first, one PR at a time, alongside the #165 lane.
- **macOS on hold** until the owner's go-ahead.
- Merge on approval at the exact head, bottom-up: list children (`gh pr list --base <branch>`), `gh pr edit <child> --base main` with explicit numbers (a loop over children was refused by the auto-mode classifier), `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`.
- Workers stop at 150k; orch hands off at 175k; at most three sessions. No new worker at 5h 95%+ (99% at 23:10Z; resets 20:50 local). RAM tight: tests foreground, one file at a time.

## Main is `4b4407e`

Merged by orch-83: #146 (`058d5b7`, review 190), #147 (`0e1b0d4`, review 191), #148 (`4b4407e`, review 192). #149 retargeted to main.

## Running

None. Both next workers are briefed, waiting for the 5h reset.

## Open PRs and queue

| PR | Head | Next |
|---|---|---|
| #165 PO-1 re-cut (draft) | `c6965aa` | Behaviors 1-5 done (w319, w322, w329). Launch **w333-po1d** (Opus medium, brief `w333-po1d.md`): behaviors 6-8 and the PR body. Then one Claude review of the whole PR (review file 193+). |
| #149 Ink summary/ledger | `bae7bc9` | Launch **w332-ink149** (Sonnet medium, brief `w332-ink149.md`): merge main (clean), fix Codex review 61 (C1, C2, C4-C7). Then a Claude review. On merge retarget #150. |
| #150, #151 Ink | old | Then #150 (Codex 62/64), #151 (65), same pattern (copy `w332-ink149.md`). |
| #139-#143 | | Re-plan onto #165 after it merges. |
| #75, #83, #81, #87, #88, #98, #100 old drafts | | Leave. |

Launch prompts lead with the task, e.g. `Port PO-1 behaviors 6 to 8 onto PR 165 ... Your name is w333-po1d. Your brief is ... Report to orch-84.` (edit `orch-83` to `orch-84` in both briefs first).

## Queue after that

1. Review 183 C1 (launcher checksum failure reaches the owner as itself, `windows.ts:315`, `postOffice.ts:362`) and review 184 C1 (`accept()` unregisters a tree removed outside `sa`): after #165's behaviors, one worker.
2. Review 189 P2 notes for the PO-5 caller (C2, C3).
3. M1b-20b Windows half (row 13), M1b-33b CI matrix without macOS (row 15), M1b-34b release (row 16).
4. Owner's checks: AC8, AC14's live half, AC22.

## Lessons

- A PO-1 behavior pair costs an Opus worker ~130k; keep one or two behaviors per worker.
- Ink PRs merge main cleanly; Sonnet fixes plus an Opus reviewer take ~15 minutes per PR.
- Workers' subjects drift past 72 characters: the Ink brief now says to count them.
