# Handoff: orchestrator 82 (`8060fba3`, address `orch-82`) to orchestrator 83 (2026-12-03)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force (2026-12-03)

- **Claude reviews again** (owner, ~22:05: Codex "is out of usage therefore claude sessions will review again ... uptil i say otherwise"). For each new PR or pushed fix: write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-03-2026-codex-review-190.md`, cut after `## Result`; **next number 191**), then a reviewer brief (copy `.shadow/v2-tools/tasks/r326-review146.md`, sed the names) and launch `r<n>-review<pr>`, Opus medium. Its "no P0/P1 (merge)" at the exact head = merge unasked.
- **Ink lane resumed** (owner, ~22:10: "are we able to get back on the ink work? i cleaned up ram"). Bottom-first through the stack, one PR at a time.
- **macOS on hold** until the owner's go-ahead (plan rows 8, 11, 12, macOS half of 13).
- Merge on approval at the exact head, bottom-up: retarget children (`gh pr edit <child> --base main`), `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`.
- Workers stop at 150k; orch hands off at 175k; at most three sessions (workers + reviewers). No new worker at 5h 95%+ (65% at 22:24). RAM is tight (4-5 GB free): tests foreground, one file at a time.

## Main is `76efc78`

Merged by orch-82: #164 (`492c9fb`), #162 packaging (`1711ce6`), #145 Ink start (`040a5ac`), #166 Windows P2 follow-ups (`76efc78`). Closed #137 (replaced by #165).

## Running

| Session | Task | Files |
|---|---|---|
| w322-po1b (`a4048b13`) | #165 PO-1 behaviors 2-3 (brief `w322-po1b.md`) | `src/v2/postOffice*`, `server*` |
| r326-review146 | Claude review 190 of #146 at `1fb697b` | read-only |

## Open PRs

| PR | Head | Next |
|---|---|---|
| #165 PO-1 re-cut (draft) | `7d5613e` + w322 | After w322: behaviors 4-8 (one or two Opus-medium workers; map in `## Left` of `w317-po1-recut.md`, decided design in `## Left` of `w319-po1a.md`). Then one review of the whole PR. |
| #146 Ink cards | `1fb697b` | Review 190 pending. On merge: retarget #147 to main, then brief #147 like `w325-ink146.md` (its last review is Codex 59). |
| #147-#151 Ink | old | One at a time: #147 (review 59), #148 (60), #149 (61), #150 (62/64), #151 (65). Files: `src/v21/ui/*`. |
| #139-#143 | | Stacked on #137's old bases: re-plan onto #165 after it merges. |
| #75, #83, #81, #87, #88, #98, #100 old drafts | | Leave. |

## Queue

1. After w322 finishes (both touch `postOffice.ts`): review 183 C1 (launcher checksum failure reaches the owner as itself, `windows.ts:315`, `postOffice.ts:362`) and review 184 C1 (`accept()` unregisters a tree removed outside `sa`). Fold into #165's later worker or run after it.
2. Review 189 P2 notes for the PO-5 caller when it is wired: refuse a folder result with `error`, `exists:false`, `reparsePoint` or `!ownedByUser` (C2); SaContain parents-first doc (C3).
3. M1b-20b Windows half (row 13), M1b-33b CI matrix without macOS (row 15), then M1b-34b release (row 16).
4. Owner's checks: AC8, AC14's live half, AC22.

## Lessons

- An Opus worker spends ~130k reading for PO-1; give each one behavior or two and point it at the `## Left` notes only.
- Merge main into an old Ink PR (`src/v21/ui` is isolated; only `package*.json` conflicted on #145) rather than re-cutting.
