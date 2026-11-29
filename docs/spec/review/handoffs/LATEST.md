# Handoff: orchestrator 77 (`0a4bb361`) to the next orchestrator (2026-11-29 ~15:25 UTC)

This file is self-contained: do not read older handoffs.

## Stopped by the owner

The owner, 2026-11-29 ~15:20 UTC: "stop all work after eveyone is done ... make sure to write the handoff then". Every worker had reported, so orch-77 closed all tabs (orch-76, w292, w298, w299) and launched nothing. **No session is running.** Start again only when the owner says so.

## Main is `9ea8ed4`

Overnight push (owner's goal: all open M1b PRs merged plus 10 new merged PRs by 13:00 UTC): **7 new PRs merged** (#153, #154, #155, #156, #157, #159, #158), plus older #135 and #138. One more new PR was opened: #160. Goal missed by 3.

## Open PRs and their next step

| PR | Head | State | Next |
|---|---|---|---|
| #136 post office onto harness git (base main) | `ecead33` | **Not ready.** Windows `postOffice.test.ts` breaks: main 55/55 in 106 s, head times out 14+ tests at 30 s because `osStartStamp` in `src/v2/git/harness.ts` spawns PowerShell for every held git command (~0.7 s each). Linux apply's 2 failures fail on main too. | Fresh Opus-medium worker, files #136's plus `src/v2/git/harness.ts`: read the start stamp once per process tree (cache it), bring Windows postOffice back near 106 s, run tests in the foreground. Don't raise timeouts. Then reviewer (round 4, P0 only), merge, retarget #137. |
| #160 macOS helper part 1, M1b-18a (main) | `def83c0` | Draft, reported done. `native/darwin/sa-contain.c`, `scripts/build-native-darwin.mjs`, `native/darwin/sa-contain.test.ts`. Linux gcc compile and smoke pass, macOS `not_run`. Self-review F1-F4 fixed, F5-F10 in a PR comment. | Review file **177** (copy `11-29-2026-codex-review-174.md`, cut after `## Result`), Opus reviewer. Follow-up: add `native/darwin/sa-contain` to `.gitignore`. |
| #144 Windows spawn speed (main) | `67039f2` | Synced with main `9ea8ed4`. tsc, build and Windows tests pass; Linux failures match main's. It changes 3 files beyond its brief (`check.test.ts`, `processTree.test.ts`, `claude.test.ts`): it dropped or rewrote main's temp-folder tests C16, C19 and C10, since the precompiled launcher has no temp folder. | Review file **178**, Opus reviewer. Check that those tests' intent is still covered. P2 note: same-user swap between the launcher's check and its spawn. Its merge unblocks 16b and 32b. |
| #137 PO-1 startup (on po-chain1) | `1425660` | Waits for #136 | Retarget to main after #136 merges. |
| #139-#143 base-po-chain2, base-guardian, base-po-trust | | Stacked | Retarget once `git merge-tree --write-tree origin/main origin/<base>` equals main's tree. |
| #145-#151 Ink v2.1 lane | | Waiting | Waits until M1 is merged. |
| #75, #83, #81, #87, #88, #98, #100 | | Old drafts | Leave them. |

## Queue (new PRs; 4-line briefs like `tasks/w297-m1b16a.md`)

1. M1b-17a (row 10, Opus): Windows DACL, folder and creation-time ops in `native/windows/SaContain.cs` and `sa-contain.ps1`.
2. M1b-16b (row 9), after #144 merges.
3. M1b-32b (row 14, packaging, `package.json`), after #144 merges.
4. M1b-33b CI matrix (row 15, `.github/workflows/ci.yml`), with 35a's and 33a's CI wiring. Review 173's P2s on #157 are notes for 33b.

## Rules in force

- Claude reviews replace Codex until the owner says otherwise. One Opus-medium reviewer per PR; review files are in `C:/Users/johns/codex-reviews/shadow-army/`, next number 177.
- Merge check in `AIConnections-worktrees/orch-74`, then a `Review:` line in the body, `gh pr ready`, `gh pr merge --merge --match-head-commit <sha>`, bottom-up, after retargeting children.
- Launch with `tasks/launch/<name>.ps1`. At most three sessions besides the orchestrator.

## Lessons

- Claude Code reaps background timers and test runs when memory is low. Workers run tests in the foreground, one file at a time.
- Opus workers reach 150k fast on native code: remind them at 145k.
- On Linux, failures that main also has don't count against a PR.
