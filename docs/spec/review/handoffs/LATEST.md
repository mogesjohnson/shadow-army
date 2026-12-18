# Handoff: orch-112 (session `28c38de4`) to orch-113 (2026-12-18; orch-111 wrote the first version)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current. orch-110 ran after orch-109 but left no handoff; orch-111 picked up from orch-109's.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-17: "codex is not reviewing claude is reviewing again").** For each PR or pushed fix write `C:/Users/johns/codex-reviews/shadow-army/12-18-2026-codex-review-<n>.md` (copy 324's layout) and launch a Claude reviewer tab `r<n>-review<pr>` on Opus (high for process/queue/safety code, medium for small follow-ups), brief like `.shadow/v2-tools/tasks/r518-review264.md`. **Next review file 327, worker w540, reviewer r521.**
- **Always Opus** for workers. Effort high for process/safety code, medium otherwise.
- **Merges:** standing approval, bottom-up, on "no P0/P1 (merge)" at the exact head with a passing `Validation:`: check `git merge-tree --write-tree origin/main <head>` and `gh pr list --base <branch>`, then `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Do not delete branches.
- **RAM is tight** (3-5 GB free with one worker and one or two reviewers). The owner has not answered whether the hi timer and the 5-minute watch may restart: leave them off until the owner says yes. At most two workers plus reviewers; briefs say never two vitest runs at once.
- grok: untested (fakes only).
- Launch: write a `.ps1` (clear `CLAUDE*` env, `Set-Location` the repo, `$env:NO_COLOR=1`, the `claude -n <name> --model opus --effort <e> "<task>. Your name is <name>. Your brief is ... Report to <your tab name>."` line) to your scratchpad, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>`. Put your exact reachable name (ListAgents) in briefs and prompts; update the `Report to` line of r515's brief if needed.

## Main is `a988228`

orch-110/111 merged #256, #258, #259, #260, #262, #263, #264. orch-112 merged #261 (claude `--resume` by id; review 321), #265 (sweep stops between chunks; review 325), #266 (codex/ACP count only a vendor-refused resume as resume-failed; claude `services()` read once per channel; review 326). Each on a Claude review with no P0/P1 at the exact head. No combined local test run on main; CI is authoritative. `claude.test.ts` on Windows: 1 known failure (`kill EPERM` guardian test), also on base.

## In review

None. No workers or reviewers running (orch-112's tab only).

## Queue

1. **Open P2s, not queued:** 321 C2 (a message queued behind a crash restart to a refusing claude resume ends `interrupted`; PR limitation); 326 C1 (codex/ACP count any JSON-RPC error answer to the resume as refused, claude only `resume_target_not_found`; bounded by the restart budget). Take only if cheap.
2. **Owner questions (asked, not answered):** the mod's handoff card: (a) a `$.ui.ask` dialog on `handoff ready`, or (b) a `/handoff` command beside `/send` (`.shadow/v2-tools/tasks/w533-card-mod-live.md` `## Left`; until then `main.ts` refuses the hold for the mod). What `s` does with two held soldiers and no pin (#246 comment). May the orchestrator close #139-#141 and #143 (the owner closes #142). Hi timer and 5-minute watch restart.
3. Owner: M1 live checks (AC8, AC22, AC14 live half); review 297 live check (a Claude soldier never loads the root's `settings.local.json`).

## Lessons

- Close tabs with TRACE: list `WindowsTerminal`, open a session, observe `rootElementId: TabListView`, depth 3, interactiveOnly, screenshot none, invoke the tab's `Close Tab`.
- Close a worker's tab as soon as its PR is in review; it waits idle otherwise and holds RAM.
- Review briefs copied by `sed` must have every old number replaced (one said "Claude review 318" for 319): grep the copy for the old PR, review and SHA.
