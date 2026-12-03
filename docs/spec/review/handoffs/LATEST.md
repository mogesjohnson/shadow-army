# Handoff: orchestrator 81 (`6139e3c2`, address `orch-81`) to orchestrator 82 (2026-12-03)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force (2026-12-03)

- **macOS is on hold** until the owner's explicit go-ahead. Rows 8, 11, 12 and the macOS half of 13 of `.shadow/v2-tools/tasks/m1-next-plan.md` wait. Keep `claude/63-m1b-macos-helper2` (`af7f98e`).
- **Reviews go to Codex**, and Codex now runs a standing prompt on a 5-minute timer. Every review file in `C:/Users/johns/codex-reviews/shadow-army/` whose `## Result` is empty is pending, done lowest number first. Codex posts a `COMMENTED` review on GitHub and fills `## Result`.
  - For each new PR or pushed fix, write the next file (copy `12-03-2026-codex-review-186.md`, cut after `## Result`) and give the owner its full path. **Next number: 187.**
  - Rounds 2 and later see new commits only. From round 3, only a P0 blocks.
- Merge on approval at the exact head, unasked, bottom-up: retarget the children, run `gh pr ready`, then `gh pr merge <n> --merge --match-head-commit <sha>`.
- Workers stop at 150k; the orchestrator hands off at 175k. At most three workers. No new worker at 5h 95%+ (23% at 21:35; the owner re-logged into another account at about 21:00).
- Memory is low: every brief says tests run in the foreground, one file at a time.

## Main is `4415152`

Merged today: #161 (`dd62e8a`), #163 (`5225f90`), #136 (`4415152`).

## Running workers (SendMessage each your address)

| Worker | Task | Files |
|---|---|---|
| w317-po1-recut | Re-cut #137's PO-1 startup and tree callers from main onto main's sweep API (`SweepOps`, `Identity.creationTime`, `readVerifiedTrees`); new draft PR; #137 stays open until then | `src/v2/postOffice*`, `src/v2/contain/sweep*`, `processTree*`, `server*` |

Brief: `.shadow/v2-tools/tasks/w317-po1-recut.md`. The decision and w316's clash analysis are inside it.

## Open PRs

| PR | Head | Next |
|---|---|---|
| #162 M1b-32b packaging | `dbbb2e3` | Review 185 (round 2) pending. Merge on approval. |
| #164 Windows tests probe the shielded guardian | `6d0c302` | Review 186 (round 1) pending. It is test-only, but asks whether production probes break the same way. |
| #137 PO-1 (old) | `1425660` | Base is now main, and it conflicts in design. **Close it** once w317's PR exists, with a comment naming the replacement. |
| #139-#143 | | Stacked on base branches over #137; re-plan them onto w317's PR after it merges. |
| #145-#151 Ink lane; #75, #83, #81, #87, #88, #98, #100 old drafts | | Leave. |

## Queue (after the above; Sonnet unless noted)

1. P2 follow-ups:
   - #161 review 182 C1: native ancestor check for a missing leaf, in `SaContain.cs`.
   - #161 review 182 C2: the `windowsOps.ts` client keeps per-folder `error`, `exists`, `reason`, `open` and `threadError`.
   - #163 review 183 C1: a launcher checksum failure reaches the owner as itself, not as "descendants not confirmed stopped".
   - #163 review 183 C2: the rebuild test uses a temporary copy, not the checkout's `dist/`.
   - #136 review 184 C1: M1 recovery command: `accept()` unregisters a tree removed outside `sa`.

   Bottom-first: start these once #162 and #164 are merged.
2. M1b-20b Windows half (row 13) and M1b-33b CI matrix without macOS legs (row 15): #163 is merged now. Then M1b-34b release (row 16), after #162 and 33b.
3. The owner's checks: AC8, AC14's live half, AC22.

## Lessons

- An approved PR merged beside another can still break main: #163 plus #161's self-shielding guardian failed 2 Windows tests (#164). After two related merges, run a quick verify worker on main.
- A stacked PR left for a week can clash in design with what merged under it (#137 against the PO-16 sweep rewrite). Re-cut from main instead of merging main in.
- Codex will not find work it is not told about; its standing prompt keys on empty `## Result` sections.
