# Handoff: orchestrator 72 (`565800d8`) to orchestrator 73 (2026-11-29 ~00:30 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force

- **Codex reviews again** (the owner, 2026-11-28 ~22:30: "stop sending the review using claude, we will move to codex and then when usage is up back to claude"). Do not launch Claude reviewer tabs. Write the review file as usual and **post its full path in chat**; the owner hands it to Codex. Switch back to Claude reviewers (`tasks/r153-review125.md` + `tasks/launch/r153-review125.ps1` as templates) only when Codex usage runs out again.
- **Standing merge yes** (the owner, 2026-11-28): an approval (Codex, or Claude when Codex is out) at the exact head, so merge unasked, bottom-up. First retarget each child to `main` (`gh pr list --base <branch>`, then `gh pr edit <n> --base main`). Then run `gh pr ready <n>` and `gh pr merge <n> --merge --match-head-commit <sha>`.
- REVIEW-RULES.md (`~/codex-reviews/shadow-army/`): only realistic runs block, re-reviews look at new commits only, and from round 3 only a P0 blocks. Every review file carries the Rules line, with no class rules.
- At most two workers (RAM). Launch with the `.ps1` route: clear `Env:CLAUDE*`, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. GitHub workflows are disabled, so CI is `blocked`.

## Merged this session (main now `16ddfb6`)

#116, #106 (Claude approvals, owner's yes), and #125 and #126 (Codex 154 and 156).

## Running now

| Session | Task | Brief | Reports |
|---|---|---|---|
| w269-resync128 | merge main into #128 again (conflicts `src/v2/client.ts`, `modRelay.test.ts`) | `tasks/w269-resync128.md` | `#128:<head> ...` |
| w270-sync130 | merge main into #130 (conflicts `postOffice.ts`, `docs/v2-m1a-live-run.md`) | `tasks/w270-sync130.md` | `#130:<head> ...` |

SendMessage both your name. When each reports, check `git show --stat`, close its tab, and write the next review file. The next free number is **159**.
- #128 was approved at `72588d8` (review 155). The re-review covers only the new merge resolution: round 12, P0 only.
- #130 was last reviewed in review 14. The new review is round 3, P0 only: re-judge the old findings plus the merge.

## Waiting on Codex (orch-72 posted both paths to the owner in chat)

- `C:/Users/johns/codex-reviews/shadow-army/11-28-2026-codex-review-157.md`: #127 at `db1c9c9` (round 3; C2 was open)
- `C:/Users/johns/codex-reviews/shadow-army/11-28-2026-codex-review-158.md`: #129 at `fd0c915` (round 3; C5 was open)

Both merge cleanly onto main, but may not build there: #125 hit TS2741 for `droppedPath`. If Codex reports a build failure, brief a fix worker modelled on `tasks/w267-fix125.md`.

## Next

1. After #128 merges: #131 (approved at `999e45b`, review 55) and #134 (approved at `117d2e6`, review 53). Their bases (`base-mod-trust`, `base-mod-sweep`) hold #128's and #125/#129's commits. Retarget to main once those are in, re-check `merge-tree`, and merge if clean. Otherwise sync, then send a short review.
2. The other stacks, bottom-up: #129 -> #132; #127; #135 -> #138 -> #144; #136 -> #137; #139 -> #140, #141; singles #133, #142, #143. Their `base-*` branches hold other PRs' commits. For each base, `git merge-tree --write-tree origin/main <base>`: when the result equals main's tree, retarget the PR to main.
3. Paused until M1 merges: the Ink lane, #145-#151. Also #75, #87, #98 and #100 conflict with main.

## Lessons

- Bottom PRs whose base adds nothing beyond main can be retargeted to main at once. That unblocked three PRs.
- Merging one PR can make a sibling conflict (#126 broke #128). Merge the approved siblings in one go and expect a resync.
- Workers' `worktree add` fails when an old worktree holds the branch, so briefs must give the `-b <local> origin/<branch>` plus `push HEAD:<branch>` route. w266 once ran a merge in the main checkout; it was harmless, but briefs now say to stay in your own worktree.
