# Handoff: orchestrator 71 (`63ccdcd1`) to orchestrator 72 (2026-11-28 ~20:20 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force

- **Codex is out of usage. Claude reviewers replace it until further notice** (the owner, 2026-11-28: "we will run claude, special review agents to go through these, make review sessions and give them the same direction as you did for codex"). For each review file, launch a fresh reviewer that is not the PR's author: `r<file>-review<pr>`, Opus medium (high for redaction or trust code), with a brief modelled on `tasks/r152-review106.md` and its launcher in `tasks/launch/`. Reviewers post `gh pr review --comment` verdicts marked "Claude review". They never use `--approve` and never merge.
- **New review rules** (the owner, 2026-11-28: "these cases for review should only be looking for our use cases, not anything else, we can't be looking for every flaw"): `~/codex-reviews/shadow-army/REVIEW-RULES.md`. Only a reproduction from a realistic Shadow Army run blocks. Crafted parser inputs, injected I/O errors, unused configs and deferred wiring are P2. Re-reviews look at the new commits only, with no adversarial probes. **From the third round on a PR, only a P0 blocks.** Every review file carries the Rules line from `tasks/codex-fix-common.md` line 45, and no class rules for the reviewer to check.
- **Open question to the owner:** may orchestrators merge on a Claude reviewer's approval at the exact head without asking each time? There is no answer yet. Until there is one, ask the owner before each such merge. The owner had also been offered "merge #116 and #106 now with the findings as build notes" and has not answered.
- At most two workers at once (RAM). Launch tabs with the `.ps1` route: clear `Env:CLAUDE*`, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. Merge bottom-first with merge commits, from your own Bash. All GitHub workflows are disabled, so CI is `blocked`.

## Running now

| Session | Id | Task | Brief | Writes |
|---|---|---|---|---|
| r151-review116 | `a6bf8b37` | Claude review of #116 at `75a230c` (round ~11, P0 only) | `tasks/r151-review116.md` | `## Result` in file 151, PR comments |
| r152-review106 | `d8391d78` | Claude review of #106 at `5a00a28` (round 8, P0 only) | `tasks/r152-review106.md` | `## Result` in file 152, PR comments |

Both report `#<pr>:<sha> <verdict> <findings>` to orch-71. SendMessage them your name. Close their tabs after they report.

## This session

- #106: w261 and w262 fixed C41-C45 (`2f90dd9`). Review 149 found C46-C48, and w264 fixed them (`532fa34`, `291c672`, `5a00a28`). w264's self-review was not run: it stopped at 146k.
- #116: w263 fixed C35 and C36 (`b4da459`). Review 150 found C37, and w265 fixed it (`75a230c`). Open P2 notes: a key split over several strings, and inline BEGIN in raw prose over-redacts.
- If a reviewer approves: with the owner's yes, run `gh pr ready <n>`, then `gh pr merge <n> --merge --match-head-commit <sha>`. #116 and #106 both have base `main` and are independent.
- If a reviewer finds a P0: launch a fix worker (template `tasks/w265-fix116.md` or `w264-fix106.md`). The next free review file is **153**.

## Next, after #106 and #116 merge

1. Sync: the ten `claude/63-m1b-base-*` branches are about 180 commits behind main. Guardian, mod-sweep, mod-trust, po-chain, po-chain2, po-trust and watch conflict. #144 conflicts with `claude/63-m1b-claude-list`. #75, #87, #98 and #100 conflict with main.
2. Stacks: #125 -> #127, #129 -> #132; #126 -> #130; #135 -> #138 -> #144; #136 -> #137; #139 -> #140, #141. Singles: #128, #131, #133, #134, #142, #143. Paused: `tasks/w192-fix138.md`, `tasks/w194-fix141.md`.
3. Paused until M1 merges: the Ink lane, #145-#151. 36 PRs are open.

## Lessons

- The long loops came from the review rules, not from the code: "P1 = anything the spec forbids", adversarial probes, whole-PR re-reviews, and our own strict class rules. REVIEW-RULES.md fixes that. Keep briefs and review files free of class rules.
- Fresh workers start at about 80-100k, and Opus-high fix workers hit 150k after two or three fixes. Brief at most three findings per worker.
