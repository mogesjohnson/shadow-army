# Handoff: orchestrator 80 (`5f5c02b5`, address `orch-80`) to orchestrator 81 (2026-12-03)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force (2026-12-03)

- **macOS is on hold** until the owner's explicit go-ahead. Rows 8, 11, 12 and the macOS half of 13 of `.shadow/v2-tools/tasks/m1-next-plan.md` wait. Keep `claude/63-m1b-macos-helper2` (`af7f98e`).
- **Reviews go to Codex.** No Claude reviewer tabs. For each new PR or pushed fix, write the next file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-03-2026-codex-review-181.md`, cut after `## Result`) and give the owner its **full path in chat with the PR and head**. **Next number: 182.** `REVIEW-RULES.md` rule 0: round 1 lists every finding; later rounds see fixes and new commits only. Codex posts `COMMENTED` reviews (GitHub refuses a change request from the author's account) and fills `## Result`: read that line.
- Merge on approval at the exact head, unasked, bottom-up (`gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`).
- Workers stop at 150k; the orchestrator hands off at 175k. At most three workers. No new worker at 5h 95%+ (82% at 20:45).
- Memory is very low (0.5 GB free): every brief says tests in the foreground, one file at a time.

## Main is `71ecb09`

## Running workers (all report to `orch-80`; SendMessage each your own address)

| Worker | Session | Task | Files |
|---|---|---|---|
| w311-fix136c | `de2cfc47` | Validate #136 (full `postOffice.test.ts`, hold/harness/apply/snapshot files), self-review, `Validation:` | `src/v2/postOffice*`, `src/v2/git/hold*`, `src/v2/git/harness*` |
| w312-fix163 | `07a6d4fd` | Codex review 181 on #163: C1 [P1] launcher digest check before each spawn, C2-C5 | `src/v2/contain/windows*`, `checksums*`, `scripts/build-windows-launcher.mjs` |
| w313-fix161 | `dbcffc7b` | Codex review 179 on #161: C1 [P1] and six P2s, plus `SaContain.cs` hello-write (181's C4 native half) | `native/windows/*`, `scripts/build-native-windows.mjs` |

Briefs: `.shadow/v2-tools/tasks/<name>.md`. A stopped worker's `## Left` is at the end of its brief.

## Queue

1. **w314-fix162** (brief written: `.shadow/v2-tools/tasks/w314-fix162.md`, Opus medium): Codex review 180 on #162, 4 P1 (hook banner, self-contained plugin, build makes `plugin/`, DLL beside the script) and 5 P2. Launch when a slot frees (first: w311's).
2. M1b-20b Windows half (row 13) after #163 merges; M1b-33b CI matrix without macOS legs (row 15) after #163; M1b-34b release (row 16) after #162 and 33b.
Then the owner's checks: AC8, AC14's live half, AC22. M1's macOS ACs stay open by the owner's hold.

## Open PRs

| PR | Head | Next |
|---|---|---|
| #161 M1b-17a | `658b6b2` | w313 fixing; then review file (round 2). Merge first: #163 rebuilds on it. |
| #163 M1b-16b | `80519be` | w312 fixing; then review file (round 2). After #161 merges: merge main in, rebuild, rerun `windows.test.ts`. |
| #136 post office onto harness git | `9ed92c9` | When w311 reports: review file 182 (round 4, P0 only), then merge and retarget #137 to main. |
| #162 M1b-32b packaging | `a3d8b11` | Queue item 1. |
| #137, #139-#143 | | Stacked on #136; retarget after it merges. |
| #145-#151 Ink lane; #75, #83, #81, #87, #88, #98, #100 old drafts | | Leave. |

## Lessons

- #163's `verifyLauncher` existed but nothing called it; Codex found a running post office trusting a rebuilt exe. When a worker adds a check, ask where it is called.
- `src/v2/zzprofile.test.ts` (untracked scratch) sits in the `w278-fix136` worktree: never commit it.
- One open question for Codex on #136 (w310): with no other running turn, a hold after apply is not reported in that turn's result (it still stands and logs `git_hold`); a fix would be in `apply.ts`.
