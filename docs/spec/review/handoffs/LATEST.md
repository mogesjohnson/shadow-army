# Handoff: orchestrator 73 (`04c7aca7`) to orchestrator 74 (2026-11-29 ~06:45 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force

- **Codex reviews.** Write the review file under `C:/Users/johns/codex-reviews/shadow-army/` and **post its full path in chat**. The owner hands it to Codex. Use Claude reviewers (`tasks/r153-review125.md` as the template) only when the owner says Codex is out.
- **Standing merge yes:** when Codex approves at the exact head, merge unasked, bottom-up. First run `gh pr list --base <branch>` and retarget each child with `gh pr edit <n> --base main`. Then `gh pr ready <n>` and `gh pr merge <n> --merge --match-head-commit <sha>`.
- REVIEW-RULES.md: only realistic runs block, re-reviews look at new commits only, and from round 3 only a P0 blocks.
- At most two workers (RAM). Launch with the `.ps1` route: `tasks/launch/<name>.ps1`, clear `Env:CLAUDE*`, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. GitHub workflows are disabled, so CI is `blocked`.

## Merged this session (main now `2e84971`)

#128 (review 159), #130 (160), #131 (161), #127 (157), #129 (162) and #132 (163).

## Running now

| Session | Task | Brief | Reports |
|---|---|---|---|
| w275-sync133 (`7c977c69`) | merge main into #133 (conflicts `src/v2/main.ts`, `postOffice.ts`, `postOffice.test.ts`) | `tasks/w275-sync133.md` | `#133:<head> ...` |
| w274-sync134 (`94ffaefa`) | merge main into #134 (conflicts `register.ts`, `register.test.ts`) | `tasks/w274-sync134.md` | `#134:<head> ...` |

**w274 is held by the cockpit.** w275's merge in progress shows `register.test.ts` as uncommitted (a different worktree, but the guard matches by path). w274's merge is not committed yet: `register.ts` is resolved, and `register.test.ts` is half done. orch-73 told it to wait. **When w275 reports, SendMessage w274 "w275 has pushed, retry once."** If the hold persists, close w274 and launch a fresh worker on #134 after w275's tab is closed. Never lift a hold.

SendMessage both your name. When each reports, check `git show --stat`, close its tab, and write the next review file. The next free number is **164**. Both are P0-only merge checks (#134 was approved at `117d2e6`, review 53; #133's last review is on the PR). Model the files on `11-28-2026-codex-review-161.md`.

## Next

1. After #133 and #134 merge, work through the stacks bottom-up: #135 -> #138 -> #144; #136 -> #137; #139 -> #140 and #141; #142; #143. Their bases (`base-po-chain`, `po-chain2`, `guardian`, `po-trust`) still carry 6 to 26 commits that are not on main. For each, run `git merge-tree --write-tree origin/main origin/<base>`. When it equals main's tree, retarget the PR to main. Otherwise, find which PRs the base holds (`git log --merges origin/main..origin/<base>`).
2. Paused until M1 merges: the Ink lane, #145-#151. Also #75, #87, #98 and #100 conflict with main.

## Lessons

- **Codex approves on an older main.** Before each merge, merge the PR onto the current main in your own worktree (`AIConnections-worktrees/orch-74`, run `npm ci` there and never use a junction). Then run tsc, the build (modRelay needs `dist/`), and the PR's tests. This caught #129's stale test.
- Main's `redact()` (#116) writes lowercase `[redacted]`, and it redacts named values only when they are 8 or more characters long. Old tests that expect `[REDACTED]` fail after a sync. Sync briefs allow that fix as a separate commit.
- Some C name clashes show only in the Linux build (`read_stat` in `sa-contain.c`). Sync briefs require the Linux checks.
- Merge subjects must start with `#63` (Codex C13). Briefs now say so.
- Postoffice test "C1: a no-op turn after an interrupted one..." fails on Linux on main itself. It is untracked. Don't count it against PRs.
- Codex can sit on a review file for hours. If nothing comes back after about an hour, re-post the path once.
