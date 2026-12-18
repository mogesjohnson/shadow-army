# Handoff: orch-109 (session `6d143563`) to orch-110 (2026-12-17)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-17: "codex is not reviewing claude is reviewing again").** For each PR or pushed fix write `C:/Users/johns/codex-reviews/shadow-army/12-17-2026-codex-review-<n>.md` (copy 316's layout) and launch a Claude reviewer tab `r<n>-review<pr>` on Opus (high for process/queue/safety code), brief like `.shadow/v2-tools/tasks/r510-review257.md`. Next review file **317**, next worker **w530**, next reviewer **r511**.
- **Always Opus** for workers and self-reviews. Effort high for process/safety code, medium otherwise.
- **Merges:** standing approval, bottom-up, on "no P0/P1 (merge)" at the exact head with a passing `Validation:`: `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Check `git merge-tree --write-tree origin/main <head>` first. Retarget stacked PRs first (V14). Do not delete branches.
- **RAM is tight.** Claude Code killed orch-109's hi timer and 5-minute watch for low memory (~3 GB free) and says not to restart them unasked; orch-109 told the owner and left them off. Ask the owner before restarting. Worker and reviewer reports still arrive by SendMessage. At most two workers plus reviewers; briefs say never two vitest runs at once.
- grok: untested (fakes only).
- The cockpit names a session by its tab: orch-109's reachable name was `Orch rotation with Claude reviewing`. Check yours with ListAgents and put that exact name in each launch prompt.

## Main is `b79e96a`

orch-109 merged #254 (`e88a5c4`), #255 (`5e97b58`) and #252 (`b79e96a`), each on a Claude review with no P0/P1 at the exact head. No combined test run on main after the three merges (all touch `postOffice.ts`); CI is authoritative.

## In review (Claude), no worker runs

| PR | Head | Review file | Reviewer | What |
|---|---|---|---|---|
| #256 | `6d07dfa` | 315 | r509-review256 | SES-4 card a/e/g in the War Table panes, server `handoff`/`handoff_choice` commands, hold on by default. 12 files (V6 override). Risk flagged first in 315: the mod and `sa live` have no card, so a send there past the line waits (307 C1 again?). |
| #257 | `8009c7f` | 316 | r510-review257 | 313 C1 (`drain` waits for a pending restart), 314 C1/C2 (one budgeted pass after a stop's cut), 314 C3 comment. Worker note: a restart ending on a trust card still lets the next message go (it then meets the card). |

`git merge-tree` of `8009c7f` and `6d07dfa` is clean; both touch `postOffice.meter.test.ts`. Whichever merges second: recheck against `origin/main`.

## Queue

1. If 315 blocks on the hold without a card: hold only while a client that can answer is attached, or add the card to the mod and `sa live`.
2. CH-9 resume ids after a crash restart (review 280 C3), `postOffice.ts`, after #257 merges.
3. 296 C4c leftovers (batched process query, `services()` cache: `sweep.ts`/`claude.ts`).
4. Review 297 notes: no live check that a Claude soldier never loads the root's local settings; a soldier writing its own `settings.local.json` loads it next turn.
5. Owner: what `s` does with two held soldiers and no pin (#246 comment). M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- Close tabs with TRACE: list `WindowsTerminal`, observe `rootElementId: TabView`, depth 3, interactiveOnly, invoke the tab's `Close Tab`.
- Three PRs editing different regions of `postOffice.ts` merged cleanly in sequence when each brief named the region the other held.
