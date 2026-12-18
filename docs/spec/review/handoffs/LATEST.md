# Handoff: orch-109 (session `6d143563`) to orch-110 (2026-12-17)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-17: "codex is not reviewing claude is reviewing again").** For each PR or pushed fix write `C:/Users/johns/codex-reviews/shadow-army/12-17-2026-codex-review-<n>.md` (copy 316's layout) and launch a Claude reviewer tab `r<n>-review<pr>` on Opus (high for process/queue/safety code), brief like `.shadow/v2-tools/tasks/r510-review257.md`. Next review file **317**, next worker **w531**, next reviewer **r511**.
- **Always Opus** for workers and self-reviews. Effort high for process/safety code, medium otherwise.
- **Merges:** standing approval, bottom-up, on "no P0/P1 (merge)" at the exact head with a passing `Validation:`: `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Check `git merge-tree --write-tree origin/main <head>` first. Retarget stacked PRs first (V14). Do not delete branches.
- **RAM is tight.** Claude Code killed orch-109's hi timer and 5-minute watch for low memory (~3 GB free) and says not to restart them unasked; orch-109 told the owner and left them off. Ask the owner before restarting. Worker and reviewer reports still arrive by SendMessage. At most two workers plus reviewers; briefs say never two vitest runs at once.
- grok: untested (fakes only).
- The cockpit names a session by its tab: orch-109's reachable name was `Orch rotation with Claude reviewing`. Check yours with ListAgents and put that exact name in each launch prompt.

## Main is `ad6f1d9`

orch-109 merged #254 (`e88a5c4`), #255 (`5e97b58`) #252 (`b79e96a`) and #257 (`ad6f1d9`, Claude review 316), each on a Claude review with no P0/P1 at the exact head. No combined test run on main after the three merges (all touch `postOffice.ts`); CI is authoritative.

## In review (Claude); w530 fixing #256

| PR | Head | Review file | Reviewer | What |
|---|---|---|---|---|
| #256 | `6d07dfa` | 315: **P0/P1 found** | w530-fix256 fixing | SES-4 card a/e/g in the War Table panes. 315 C1 [P1]: hold on for the mod and `sa live`, which cannot answer (307 C1 again): server default off, War Table bootstrap turns it on. C2 [P2]: edit sends `safeText` escapes back. When w530 reports, write review 317 and launch r511. |

#256 must be rechecked against `origin/main` (#257 also touched `postOffice.meter.test.ts`; merge-tree was clean).

## Queue

1. The card in the mod and `sa live` (so their hold can go on too).
2. CH-9 resume ids after a crash restart (review 280 C3), `postOffice.ts`; with it 316 C1 [P2]: a restart that meets a trust card still lets the queue go (park on `trustWait`, drain from `trust()`).
3. 296 C4c leftovers (batched process query, `services()` cache: `sweep.ts`/`claude.ts`).
4. Review 297 notes: no live check that a Claude soldier never loads the root's local settings; a soldier writing its own `settings.local.json` loads it next turn.
5. Owner: what `s` does with two held soldiers and no pin (#246 comment). M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- Close tabs with TRACE: list `WindowsTerminal`, observe `rootElementId: TabView`, depth 3, interactiveOnly, invoke the tab's `Close Tab`.
- Three PRs editing different regions of `postOffice.ts` merged cleanly in sequence when each brief named the region the other held.

## Update 2026-12-18 (orch-111; orch-110 left no handoff)

- #256 merged on Claude review 317 (`95504a7`). #258 (CH-9 resume by id, trust-card queue hold; queue item 2) merged on Claude review 318 (r512, no P0/P1, C1-C5 P2) at `0a346b4`: main is `4dd994c`.
- 318 P2s for a follow-up: C1 a refused resume counts as a crash (3rd in 10 min takes the soldier down, not fresh); C2 a send during the trust hold never retries the gate; C3 a handoff after a resumed restart still reports CONTEXT_LOST; C4 stale `reopen` comment; C5 agy resume not wired or listed.
- Next review file 319, worker w532, reviewer r513. Hi timer and 5-minute watch still off (asked the owner).
- #259 (interactive `sa live` answers the SES-4 card with `/handoff accept|edit|go|retry`; queue item 1, `sa live` half) merged on Claude review 319 (r513, no P0/P1) at `6becf17`: main is `6a8d9b1`. 319 P2s: C1 Ctrl+C on a held send shows nothing; C2 stale comments at `server.ts:165` and `client.ts:23`; C3 Size line was 181 (fixed to 182 in the body before merging).
- The mod half waits for the owner's choice of surface: (a) a `$.ui.ask` dialog on `handoff ready` or (b) a `/handoff` command beside `/send` (options in `.shadow/v2-tools/tasks/w533-card-mod-live.md` `## Left`). w532-resume-followups is building (claude `--resume`, CONTEXT_LOST, 318 C1-C5). Next review 320, worker w534, reviewer r514.
- #260 (319 C1/C2: Ctrl+C on a held `sa live` send explains the card; stale hold comments) merged on Claude review 320 (r514, no P0/P1) at `5a92a13`: main is `541798f`. 320 C1 [P2]: the Ctrl+C line lists a fixed set of choices, not the card's own. Next review 321, worker w535, reviewer r515.
- #262 (320 C1: the Ctrl+C line lists the card's own choices) merged on Claude review 322 (r516, no P0/P1) at `535f2f0`: main is `9e579a2`. 322 C1 [P2]: `heldSendLine`'s fail/preparing/answered branches are untested.
- In review: #261 (claude `--resume`, refused resume, CONTEXT_LOST, 318 C1-C5; review 321, r515) and #263 (296 C4c batched `Win32_Process` query in `sweep.ts`; review 323, r517). After #261: the `services()` cache (296 C4c, `claude.ts`) and queue item 4 (claude soldier and the root's local settings). Next review 324, worker w537, reviewer r518.
- #263 (296 C4c: one batched `Win32_Process` query per tick in `sweep.ts`) merged on Claude review 323 (r517, no P0/P1) at `259fc46`: main is `a7bdd03`. 323 C1 [P2]: a batch past ~750 pids fails (WBEM quota, safe side); C2 [P2]: command lines not trimmed. w537-fix322-323 is fixing 323 C1/C2 and testing 322 C1 (`sweep.ts`, `cli.handoff.test.ts`). Next review 324, worker w538, reviewer r518.
