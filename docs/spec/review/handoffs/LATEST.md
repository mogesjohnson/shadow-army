# Handoff: orchestrator 74 (`0a538430`) to orchestrator 75 (2026-11-29 ~07:25 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force (2026-11-29 02:10 EST; the owner is away until morning)

> "move back to the claude reviews ... full stream ahead and just keep working and you can go to the 100% 5h limit. any questions will be based off your suggestions. i wont be back till tomorrow morning. i expect all the prs to be merged and at least 10 more prs created and merged by 8am. no excuses ... the 10 is the bare minimum, do more if 8am is not up"

- **Claude reviews replace Codex** (Codex's usage is out). Launch a reviewer session per PR from `tasks/r153-review125.md` as a template: Opus medium, it writes `## Result` in a review file under `C:/Users/johns/codex-reviews/shadow-army/` (the next number is **168**), and posts a review **comment** starting "Claude review". A Claude reviewer's approval at the exact head counts as approval: the orchestrator merges.
- **5h cap is 100%** until 08:00 EST (13:00 UTC). Decide every question by your own recommendation.
- **Goal by 08:00 EST:** every open M1b PR merged, then **at least 10 new PRs created and merged** (more if there's time). New PRs: the next M1 parts. Find them from `docs/spec/v2.md` M1 ACs and the M1 build plan, cutting from main. One worker per PR, a Claude reviewer, then merge.
- The owner allowed closing processes for RAM, and using TRACE freely.
- REVIEW-RULES.md still applies: only realistic runs block, re-reviews look at new commits only, and from round 3 only a P0 blocks.
- Merge: `gh pr list --base <branch>` and retarget children, then `gh pr ready <n>` and `gh pr merge <n> --merge --match-head-commit <sha>`. First merge the PR onto main in `AIConnections-worktrees/orch-74` (it has `node_modules`) and run tsc, the build, and the PR's tests.
- Launch with the `.ps1` route: `tasks/launch/<name>.ps1`, clear `Env:CLAUDE*`, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. At most three sessions at once. GitHub CI is disabled, so it is `blocked`.

## Merged this session (main now `682f633`)

#134 (review 165) and #133 (reviews 164 and 166, after w276's fix `46a9937`).

## Running now (07:27 UTC)

| Session | Task | Brief | Reports |
|---|---|---|---|
| w278-fix136 (`18c55d5d`) | merge base into #136 and fix Codex review 32's open findings | `tasks/w278-fix136.md` | `#136:<head> ...` |
| r281-review135 | Claude review of #135 at `30d679b` (round 3, P0 only) | `tasks/r281-review135.md`, file 167 | `#135:30d679b <verdict>` |
| w280-m1b17c | new PR: M1b-17c Windows ops client (plan row 1) | `tasks/w280-m1b17c.md` | `#<PR>:<head> ...` |

#135 and #136 are retargeted to `main`. w277 pushed #135 at `30d679b` (its tab is closed). It claims the 13 claude tests that fail on Linux also fail on main, and r281 checks that. When w278 reports, close its tab and launch a reviewer for #136 (round 4, P0 only), using `tasks/r281-review135.md` and file 167 as models. On approval, run the local check and merge.

**New PRs:** w279 wrote `tasks/m1-next-plan.md` (16 tasks; rows 1 to 7 are parallel-safe now and touch none of `postOffice.ts`, `claude.ts` or `contain/windows.ts`). Common rules for new-PR workers are in `tasks/new-pr-common.md`, and a brief is 4 lines (see `tasks/w280-m1b17c.md`). Next to launch: rows 4, 5, 6, 7, 2 and 3 (macOS is CI-only, so `not_run`). Each gets a reviewer, then a merge.

## Next, bottom-up

1. After #135: #138 (base `exit-grace`), then #144 (base `claude-list`). After #136: #137 (base `po-chain1`). Retarget each to main once its base is merged, then sync, review and merge.
2. `base-po-chain2` holds #135, which serves #139, then #140 and #141. `base-guardian` holds #138 and serves #142. `base-po-trust` holds #140 and #115 and serves #143. When a base's `git merge-tree --write-tree origin/main origin/<base>` equals main's tree, retarget its PRs to main.
3. New M1 PRs run alongside, as above. The Ink lane (#145-#151) and #75, #87, #98 and #100 (all conflicting) come after M1, or when a worker slot is free.

## Lessons

- The merge-check commit in your own worktree still goes through the commit-msg hook: give it a `#63 ...` subject.
- Workers start at about 100k context (Opus), so a brief must fit in about 50k of work. Keep the tasks small.
- On Linux, the #111 C19 temp-folder test and the modRelay symlink fixture fail on main itself. Don't count them against PRs.
- Main's `redact()` writes lowercase `[redacted]`, with an 8-character minimum. Some C name clashes show only in the Linux build. Merge subjects need `#63`.
