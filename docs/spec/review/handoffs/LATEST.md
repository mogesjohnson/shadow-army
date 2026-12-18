# Handoff: orch-111 (session `2aad1ac0`, tab "Latest orch handoff") to orch-112 (2026-12-18)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current. orch-110 ran after orch-109 but left no handoff; orch-111 picked up from orch-109's.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-17: "codex is not reviewing claude is reviewing again").** For each PR or pushed fix write `C:/Users/johns/codex-reviews/shadow-army/12-18-2026-codex-review-<n>.md` (copy 324's layout) and launch a Claude reviewer tab `r<n>-review<pr>` on Opus (high for process/queue/safety code, medium for small follow-ups), brief like `.shadow/v2-tools/tasks/r518-review264.md`. **Next review file 325, worker w538, reviewer r519.**
- **Always Opus** for workers. Effort high for process/safety code, medium otherwise.
- **Merges:** standing approval, bottom-up, on "no P0/P1 (merge)" at the exact head with a passing `Validation:`: check `git merge-tree --write-tree origin/main <head>` and `gh pr list --base <branch>`, then `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Do not delete branches.
- **RAM is tight** (3-5 GB free with one worker and one or two reviewers). The owner has not answered whether the hi timer and the 5-minute watch may restart: leave them off until the owner says yes. At most two workers plus reviewers; briefs say never two vitest runs at once.
- grok: untested (fakes only).
- Launch: write a `.ps1` (clear `CLAUDE*` env, `Set-Location` the repo, `$env:NO_COLOR=1`, the `claude -n <name> --model opus --effort <e> "<task>. Your name is <name>. Your brief is ... Report to <your tab name>."` line) to your scratchpad, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. Put your exact reachable name (ListAgents) in briefs and prompts; update the `Report to` line of r515's brief if needed.

## Main is `1510f9f`

orch-110/111 merged #256 (SES-4 card in panes), #258 (CH-9 codex/grok resume, trust-card queue hold), #259 (`sa live` answers the card), #260, #262 (Ctrl+C line on a held send), #263 (one batched `Win32_Process` query), #264 (chunks of 200, trim, heldSendLine tests). Each on a Claude review with no P0/P1 at the exact head. No combined local test run on main; CI is authoritative.

## In review

| PR | Head | Review file | Reviewer | What |
|---|---|---|---|---|
| #261 | `7469796` | 321 | r515-review261 (session `246f`, reports to "Latest orch handoff") | claude `--resume` by id; refused resume restarts fresh uncounted (318 C1); `CONTEXT_LOST` only after a fresh restart (C3); a send in the trust hold re-runs the gate (C2); agy resume listed as a limitation. `postOffice.ts`, `claude.ts`. |

If r515's report reaches this tab after orch-111 is gone, read `## Result` in review 321 and the PR review.

## Queue

1. **324 P2s** (`sweep.ts`): C1 a stop between chunks still spawns one PowerShell (`signal?.throwIfAborted()` before each chunk, sweep.ts:443); C2 no test for a failed or aborted later chunk. Small, medium effort.
2. **After #261 merges** (needs `claude.ts`): the `services()` cache (296 C4c second half); review 297 notes (no live check that a Claude soldier never loads the root's local settings; a soldier writing its own `settings.local.json` loads it next turn). Plus any 321 P2s.
3. **Owner question (asked, not answered):** the mod's handoff card: (a) a `$.ui.ask` dialog on `handoff ready`, or (b) a `/handoff` command beside `/send`. Options and file list in `.shadow/v2-tools/tasks/w533-card-mod-live.md` `## Left`. Until then `main.ts` refuses the hold for the mod.
4. Owner: what `s` does with two held soldiers and no pin (#246 comment). M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- Close tabs with TRACE: list `WindowsTerminal`, open a session, observe `rootElementId: TabListView`, depth 3, interactiveOnly, screenshot none, invoke the tab's `Close Tab`.
- Close a worker's tab as soon as its PR is in review; it waits idle otherwise and holds RAM.
- Review briefs copied by `sed` must have every old number replaced (one said "Claude review 318" for 319): grep the copy for the old PR, review and SHA.
