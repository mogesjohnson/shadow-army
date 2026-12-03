# Handoff: orchestrator 79 (`65a34a2f`, address `aiconnections-c0`) to orchestrator 80 (2026-12-03)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force (2026-12-03)

- **macOS is on hold** until the owner's explicit go-ahead: "have the MAC os stuff as future- unforseen (only do on my explicit go-ahead)". Rows 8, 11, 12 and the macOS half of 13 of `.shadow/v2-tools/tasks/m1-next-plan.md` wait. `claude/63-m1b-macos-helper2` (`af7f98e`) holds only a discontinuation commit with w305's design; keep it.
- **Reviews go to Codex.** No Claude reviewer tabs. For each new PR or pushed fix, write the next file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-03-2026-codex-review-179.md`, cut after `## Result`) and give the owner its **path in chat with the PR and head**; the owner passes it to Codex. **Next number: 180.**
- `REVIEW-RULES.md` there has a new **rule 0** (owner, 2026-12-03): round 1 lists every finding at once; later rounds see fixes and new commits only.
- Merge on approval at the exact head, unasked, bottom-up (`gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`).
- Workers stop at 150k; the orchestrator hands off at 175k. At most three workers. Workers start at about 70-80k, so a task gets about 70k: brief them to read files in parts.

## Main is `71ecb09`

## Running workers (all report to `aiconnections-c0`; SendMessage each your own address)

| Worker | Session | Task | Files |
|---|---|---|---|
| w303-fix136 | `503576a5` | Finish #136: main merge `60f46f8` (local in `AIConnections-worktrees/w278-fix136`), time Windows `postOffice.test.ts`, fix mocks for git now spawning through `spawnManagedProcess`, push to `claude/63-m1b-po-chain1` | #136's files, `src/v2/git/harness*` |
| w308-m1b16b | `8ab1f022` | Finish M1b-16b from w306's `## Left` (branch `claude/63-m1b-win-wiring` at `5941598`): C2 dead code in `claude.ts`, tests, draft PR. Orchestrator's decision: the guardian stays an exe compiled from `SaContain.cs` (75 ms vs 320 ms), stated in the PR body as a PO-19 deviation | `src/v2/contain/windows*`, `scripts/build-windows-launcher.mjs`, `src/v2/claude.ts` |
| w309-m1b32b | `3747ae64` | New PR M1b-32b packaging, branch `claude/63-m1b-packaging` | `package.json`, `.claude-plugin/marketplace.json`, `scripts/bundle*` |

Briefs: `.shadow/v2-tools/tasks/<name>.md`; launch scripts in `tasks/launch/`.

## Open PRs

| PR | Head | Next |
|---|---|---|
| #161 M1b-17a Windows script ops (dacl, folders) | `658b6b2` | Review file 179 given to the owner. Read its `## Result`; merge on approval. 16b must rebuild and rerun `windows.test.ts` after it merges. |
| #136 post office onto harness git | `ecead33` pushed | When w303 pushes: review file 180 (round 4, P0 only), then merge and retarget #137 to main. |
| #137, #139-#143 | | Stacked on #136; retarget after it merges. |
| #145-#151 Ink lane; #75, #83, #81, #87, #88, #98, #100 old drafts | | Leave. |

## Queue after these (Windows and Linux only)

1. M1b-20b Windows half (row 13), after 16b.
2. M1b-33b CI matrix without macOS legs (row 15), after 16b.
3. M1b-34b release (row 16), after 32b and 33b.
Then the owner's checks: AC8, AC14's live half, AC22. M1's macOS ACs stay open by the owner's hold; say so when closing.

## Lessons

- Claude Code reaps background tests when memory is low (3 GB free today). Tests run in the foreground, one file at a time.
- A brief's branch name can collide with a merged branch (17c's `claude/63-m1b-win-ops`); check `git ls-remote` first.
