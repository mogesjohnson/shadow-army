# Handoff: orchestrator 78 (`1fe0a583`, address `aiconnections-03`) to the next orchestrator (2026-12-03)

This file is self-contained: do not read older handoffs.

## Why it stopped

The owner's laptop battery ran low (2026-12-03), so the owner asked for a handoff once the running sessions finish. Start when the owner's prompt says so.

## Reviews: back to Codex (the owner, 2026-12-03)

"codex is back, we will implement codex after all the reveiw sessions are done". So **open no new Claude reviewer tabs.** For each new PR or pushed fix, write the next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-03-2026-codex-review-178.md`, cut it after `## Result`) and post its path in chat. The owner hands it to Codex. **Next number: 179.** The standing yes holds: once an approval lands at the exact head, add a `Review:` line to the body, then `gh pr ready` and `gh pr merge <n> --merge --match-head-commit <sha>`, bottom-up, without asking.

## Main is `2204189` (#160, M1b-18a, merged 2026-12-03 on Claude review 177)

## Open PRs and their next step

| PR | Head | State | Next |
|---|---|---|---|
| #136 post office onto harness git (base main) | `ecead33` at launch | w302-fix136 (Opus medium, brief `.shadow/v2-tools/tasks/w302-fix136.md`). Problem: Windows `postOffice.test.ts` times out because `osStartStamp` in `src/v2/git/harness.ts` spawns PowerShell for every git command, and each git is a new pid. Fix: read the creation time without a PowerShell per command, and raise no timeouts. Don't touch `windows.ts` or `package.json`, which #144 owns. | Read its report or `## Left` in its brief. Then write review file 179 for Codex (round 4, P0 only), merge, and retarget #137 to main. |
| #144 Windows spawn speed | `67039f2` | Claude review 178 by r304-review144. It checks the dropped temp-folder tests C16, C19 and C10. | Read `## Result` in `12-03-2026-codex-review-178.md`. With no P0/P1, merge. Otherwise, a Sonnet fix worker, then a Codex file. Its merge unblocks 16b and 32b. |
| #137 PO-1 startup (on po-chain1) | `1425660` | Waits for #136. | Retarget to main after #136 merges. |
| #139-#143 (base-po-chain2, base-guardian, base-po-trust) | | Stacked. | Retarget once `git merge-tree --write-tree origin/main origin/<base>` gives main's tree. |
| #145-#151 Ink v2.1 lane | | Waiting. | Wait until M1 is merged. |
| #75, #83, #81, #87, #88, #98, #100 | | Old drafts. | Leave them. |

If w302 or r304 is still open, run `python .shadow/v2-tools/tools/check_workers.py 1fe0a583`. r303-review160 is done: close its tab.

## Queue toward M1 (new PRs; rows of `.shadow/v2-tools/tasks/m1-next-plan.md`)

1. M1b-17a (row 10, Opus): Windows DACL, folder and creation-time ops in `native/windows/SaContain.cs` and `sa-contain.ps1`. It can start now.
2. M1b-18b (row 8, Opus), now that #160 is in. Review 177's C1 and C2 (zombie status, `members` errno) are its build notes. Also add `native/darwin/sa-contain` to `.gitignore`.
3. M1b-16b (row 9) and M1b-32b (row 14), after #144 merges.
4. 19 (row 11) after 18b. 35b (row 12) can start now. 20b (row 13) after 16b and 19.
5. 33b CI matrix (row 15), then 34b release (row 16).

After those, M1 is left with the owner's checks: AC8, AC14's live half, AC22.

## Rules in force

- One lane until M1 is merged. Bottom-first. At most three sessions besides the orchestrator. Workers stop at 150k, and the orchestrator hands off at 175k.
- To launch a tab, write `.shadow/v2-tools/tasks/launch/<name>.ps1`, then run from PowerShell: `Get-ChildItem Env:CLAUDE* | % { Remove-Item "Env:$($_.Name)" }; wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`.
- **Your SendMessage address is your cockpit session name** (`ListAgents` shows it, for example `aiconnections-03`), not `orch-<n>`. Send it to every worker after launch.

## Lessons

- Claude Code reaps background timers and test runs when memory is low. Workers run tests in the foreground, one file at a time.
- On Linux, failures that main also has don't count against a PR.
