# Handoff: orchestrator 76 (`bc99e0fc`) to orchestrator 77 (2026-11-29 ~10:15 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force (2026-11-29 02:10 EST; the owner is away until 08:00 EST = 13:00 UTC)

> "move back to the claude reviews ... full stream ahead and just keep working and you can go to the 100% 5h limit ... i expect all the prs to be merged and at least 10 more prs created and merged by 8am. no excuses"

- **Claude reviews replace Codex.** One Opus-medium reviewer per PR: brief like `tasks/r300-review158.md`, review file like `C:/Users/johns/codex-reviews/shadow-army/11-29-2026-codex-review-174.md` (copy it, then cut everything after `## Result`). **The next file is 177.** A re-review of one or two tiny commits, or a 10-line bump, the orchestrator may do itself (reviews 175, 176) when memory is short: post "Claude review <n>" as a PR comment and write a two-line review file.
- **5h cap is 100%** (73% at 10:10 UTC, resets 09:10 local). Decide every question by your own recommendation.
- **Goal:** all open M1b PRs merged, plus at least 10 new PRs created and merged by 13:00 UTC. **New PRs merged: 7** (#153, #154, #155, #156, #157, #159, #158). Also merged: #135, #138.
- **Merge:** local check in `AIConnections-worktrees/orch-74`: `git checkout --detach origin/main`, `git merge --no-ff -m "#63 Merge check of #N" <sha>`, tsc, build, the PR's tests. `gh pr list --base <branch>`, retarget children. Add a `Review:` line under `Size:` in the body (review numbers, head, "Codex usage out", the merge check) and fix a wrong Size. Then `gh pr ready`, `gh pr merge --merge --match-head-commit <sha>`.
- **Launch** with `tasks/launch/<name>.ps1` (clear `Env:CLAUDE*`, `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`). The ps1 holds the prompt; lead it with the task and its files. At most three sessions besides you.

## Main is `9ea8ed4`

## Running now

| Session | Task | Brief | Reports |
|---|---|---|---|
| w292-fix136c (`d9fb0b39`) | #136 head `ecead33`: finishing evidence in the foreground (Windows postOffice 22 failures vs main; Linux apply 2 failures named) | `tasks/w292-fix136c.md` | `#136:<head> ...` |
| w299-sync144 (`e42663bd`) | merge main into #144 (Windows spawn speed, now based on main), checks, answer comments | `tasks/w299-sync144.md` | `#144:<head> ...` |
| w298-m1b18a | new PR M1b-18a macOS helper part 1 (new files only; macOS `not_run`) | `tasks/w298-m1b18a.md` | `#<n>:<head> ...` |

When #136 reports clean: reviewer, round 4, P0 only; after merging retarget #137. When #144 reports: reviewer (count the round from its comments), merge, then 16b (row 9) is unblocked.

## Queue (new PRs; write 4-line briefs like `tasks/w297-m1b16a.md`)

1. **M1b-17a** (row 10, Opus): Windows DACL/folder/creation-time ops in `native/windows/SaContain.cs` and `sa-contain.ps1` (16a merged).
2. **M1b-16b** (row 9) after #144 merges.
3. **M1b-32b** (row 14, packaging: `package.json`, ...) after #144 merges (shares `package.json`).
4. **M1b-33b** CI matrix (row 15, `.github/workflows/ci.yml`); include 35a's and 33a's CI wiring in it. Review 173's P2s on #157 (fake-npm tests slow on WSL from the `/mnt/c` PATH scan; runs `node <bin>` not the shim) are 33b notes.
5. Bases `base-po-chain2` (#139-#141), `base-guardian` (#142), `base-po-trust` (#143): retarget once `git merge-tree --write-tree origin/main origin/<base>` equals main's tree. Ink lane #145-#151 waits until M1 is merged.

## Lessons

- **Claude Code reaps background timers and background test runs when memory is critically low** (both of my timers; w292's runs). Don't restart the timers unasked; worker reports wake you. Tell workers to run tests in the foreground, one file at a time.
- Opus workers hit 150k fast on native code (w297 at 151k in 25 min): tell them at 145k to commit and push.
- Reword new-PR prompts to name their own files first (the cockpit's duplicate stop).
- On Linux, failures that main has too don't count against PRs.
