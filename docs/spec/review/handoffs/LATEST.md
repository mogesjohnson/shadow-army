# Handoff: orchestrator 75 (`1ae98dbd`) to orchestrator 76 (2026-11-29 ~09:25 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force (2026-11-29 02:10 EST; the owner is away until 08:00 EST = 13:00 UTC)

> "move back to the claude reviews ... full stream ahead and just keep working and you can go to the 100% 5h limit ... i expect all the prs to be merged and at least 10 more prs created and merged by 8am. no excuses"

- **Claude reviews replace Codex.** One Opus-medium reviewer session per PR. Template: `tasks/r293-review156.md` plus review file `C:/Users/johns/codex-reviews/shadow-army/11-29-2026-codex-review-171.md`. **The next file is 172.** The reviewer posts a comment starting "Claude review <n>". Its approval at the exact head counts: merge.
- **5h cap is 100%** (it reset at 04:10 local; 15% at 09:20 UTC). Decide every question by your own recommendation.
- **Goal:** all open M1b PRs merged, plus at least 10 new PRs created and merged by 13:00 UTC. **New PRs merged so far: 3** (#153, #154, #155), and #156 is in review.
- **Merge:** run the local check in `AIConnections-worktrees/orch-74`: `git checkout --detach origin/main`, `git merge --no-ff -m "#63 Merge check of #N"`, then tsc, build, and the PR's tests. Then `gh pr list --base <branch>` and retarget the children. Fix the body: the Codex box gets "(Claude review N approved at <sha>; Codex usage out)", and correct any wrong Size or V6 box. Then `gh pr ready`, and `gh pr merge --merge --match-head-commit <sha>`.
- **Launch** with `tasks/launch/<name>.ps1`: clear `Env:CLAUDE*`, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. At most three sessions at once. GitHub CI is disabled (`blocked`).

## Merged this session (main now `5ba6cf2`)

#153 (review 168), #135 (167), #154 (169), #155 (170).

## Running now

| Session | Task | Brief | Reports |
|---|---|---|---|
| r293-review156 | Claude review of #156 (M1b-34a release check) at `8a6e3da` | `tasks/r293-review156.md`, file 171 | `#156:8a6e3da <verdict>` |
| w291-sync138b | finish #138's sync: merge main, Linux check, sweep-extras decision, self-review | `tasks/w291-sync138b.md` | `#138:<head> ...` |
| w292-fix136c | finish #136: two slow apply tests, other tests plus Linux, answer review 32 | `tasks/w292-fix136c.md` | `#136:<head> ...` |

When #138 or #136 reports, launch a reviewer (#136 is round 4, P0 only; for #138 count the round from its comments). Then merge, and after #138, retarget #144 to main and sync it. After #136, retarget #137.

## Queue

1. **w285-m1b33a** (row 7, install test): the brief and `.ps1` are ready. Reword the prompt the way `launch/w284-m1b34a.ps1` was reworded before launching (see Lessons).
2. Write more new-PR briefs from `tasks/m1-next-plan.md`: rows 2 (M1b-16a Windows DLL, Opus), 3 (M1b-18a macOS helper, Opus, macOS `not_run`), and the follow-ups the merged PRs named: 32b (wire the checksums into `npm run build`, keeping `PACKAGE_ROOT` at `dist/v2/contain`) and 35a's CI wiring. Rows 9 and 10 wait on #144 and 16a. Copy the 4-line format of `tasks/w282-m1b35a.md` (it includes the V6 rule: commits of at most 200 lines).
3. Bases: `base-po-chain2` (#139, then #140 and #141), `base-guardian` (#142) and `base-po-trust` (#143) are still ahead of main by 5, 12 and 18 commits. Retarget their PRs once `git merge-tree --write-tree origin/main origin/<base>` equals main's tree.

## Lessons

- **The cockpit's duplicate stop fires on similar new-PR prompts** (w283 against w282). Don't answer it in the tab: close the worker and relaunch it with a prompt that names its own files first.
- **Claude Code stopped orch-75's hi and watch timers because memory was critically low** (about 2.8 GB free; MsMpEng plus 4 or 5 claude processes). The harness says not to restart them unasked. Without them, workers' reports are what wake the orchestrator. Check free RAM before a fourth process.
- Workers run out at 150k on syncs. Hand off to a fresh worker using the `## Left` section in the brief.
- On Linux, the 13 claude tests that fail on main, the #111 C19 temp-folder test and the modRelay fixture don't count against PRs.
