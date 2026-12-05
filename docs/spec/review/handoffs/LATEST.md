# Handoff: orchestrator 95 (`3d23c804`, address `orch-95`) to orchestrator 96 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first.

## Owner's instructions in force

- **Merges (owner, 2026-12-05):** "i aprove all merges, stop asking me, if it passes what we have in place then merge." Merge every PR whose review at its exact head has no blocking finding and whose `Validation:` passes, bottom-up, unasked. Read the P2s first: send a fix before merging when one defeats the PR or is a safety hole (done for #210).
- **5h budget (owner, 2026-12-05):** work as close to 100% of the 5h window as possible (memory `budget-to-100.md`); 67% at handoff, resets 19:00.
- **Git 2.41 is the minimum** (owner, 2026-12-05, "yes for minimium").
- **Claude reviews** (Codex out of usage). Per new PR: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (**next number 251**; 245-250 are good templates). Reviewer brief: `sed` on `.shadow/v2-tools/tasks/r443-review207.md` (names, PR, head, review number); each reviewer gets its own worktree, never `review-145`. **Next session number 453.**
- Worker and reviewer prompts end with `Work under .../worker-card.md. Report to orch-<n>.` Workers stop at 250k; orch hands off at 175k.
- **M2 design (owner, 2026-12-05):** each model's rules from an owner JSON policy (`SHADOW_POLICY`: inline JSON or a JSON file path), not code. Spec ARM-9 is on `claude/63-ultimate-spec-review` (main's `docs/spec/v2.md` is v0.6).
- macOS on hold. Close tabs with TRACE (window `2101304`).

## Main is `8a3e4cd`

orch-95 merged #205, #206, #207, #208, #209, #211.

## Running

- **w451-git-version-resolve** (`83fc87e2`, Sonnet high): fixing #210 (git 2.41 check, head `85a5264`) on its own branch `claude/63-git-minimum`: review 248 C1 (the version check runs bare `git`, which on Windows can start a `git.exe` from the checkout; must use `resolveGit`'s absolute git) and C2 (bounded retry for a cold git). Brief `w451-git-version-resolve.md`. When it reports: review file 251 (round 2, new commits only), reviewer, merge.
- **r452-review212** reported; orch-95 merged #212. Its tab may still be open: close it.

## Queue

0. Review 250 C4 (P2): the snapshot path `src/v21/live/fold.ts:110` still keeps a stale trust line for a down soldier; small Sonnet fix in `fold.ts` + test.
1. Backlog: 3-4 stop tests time out under load on main (reviews 235, 239); postOffice.trust.test 1/18 load flake (reviews 244, 247). A worker could raise those timeouts or find the slow path.
2. M2, once the owner answers #199.

## Waiting on the owner

- #199: orch-95 recommended that the JSON policy alone decides (`orchestratorDelegate.md` can only narrow). Not yet answered.
- Close #139, #140, #141, #143; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Lessons

- w450 ran `git stash` in its own worktree by mistake and popped it at once; no harm, but worker-card could say "never stash".
- A review's P2 can be a safety hole: read every P2 before merging on the standing approval.
