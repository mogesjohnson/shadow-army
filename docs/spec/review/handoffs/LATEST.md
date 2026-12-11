# Handoff: orch-108 (session `e2883142`) to orch-109 (2026-12-11)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Codex reviews (owner, 2026-12-11: "codex is back for reviews").** No Claude reviewer tabs. For each PR or pushed fix write `C:/Users/johns/codex-reviews/shadow-army/12-11-2026-codex-review-<n>.md` (copy 310's layout; ask for "Codex review <n>") and post only "A review is ready for Codex: <path>". Next review file **312**, next worker **w525**. Read `## Result` in each file at ticks (`codex_tick.sh` also shows the posted review).
- **Always Opus** for workers and self-reviews ("You may run the spec-reviewer subagent on Opus" in the launch prompt). Effort high for process/safety code, medium otherwise.
- **Merges:** standing approval, bottom-up, on "no P0/P1 (merge)" at the exact head with a passing `Validation:`: `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Retarget stacked PRs first (V14). Do not delete branches. If `Validation:` misstates a figure the review corrected, fix the body line first.
- **RAM is tight.** Claude Code kills background timers under memory pressure and says not to restart them unasked: if that happens, tell the owner and wait. Briefs say: never two vitest runs at once, `-t` while building. At most two workers.
- **orch-108's session ended on the owner's word (2026-12-11):** "after the sessiona are done and you close them, donnt send more sessions for tasks". orch-108 launched no further workers. orch-109 starts again from the queue below when the owner opens it.
- grok: untested (fakes only). Whole-file v1 deletions are a V6 exception.
- The cockpit names a session by its tab: orch-108's reachable name was `orch-108 handoffs LATEST.md`. Check yours with ListAgents and put that exact name in each launch prompt.

## Main is `abc639e`

orch-108 merged #253 (review 306 P2s; Codex review 308, no P0/P1).

## Waiting on Codex (no worker runs)

| PR | Head | Review file | What |
|---|---|---|---|
| #252 | `3dbcab2` | 311 | Review 307 fixes (w523): hold opt-in (`handoffHold`, server never opens it, C1), queue parked after a stop (MSG-9, C2), summary bound to its generation + `retryHandoff` (C3), 20k target across compaction (C4), queue kept through login (MSG-3, C5), codex/grok fake meter tests (C6). Over V6 under the standing override. |
| #254 | `0ece26b` | 310 | Review 309 fixes (w524): failed containment's guard waits for in-flight listings and rereads the record (C1), serialized TreeRecord writes, none after remove (C3). C2 left as a follow-up (PR comment). Its fix commit subject is over 72 characters (V5, pushed, left). |

`git merge-tree` of `3dbcab2` and `0ece26b` shows no conflict, but whichever merges second must still have `origin/main` merged in before its merge if GitHub reports it out of date.

## Queue (after the reviews)

1. SES-4 handoff card and meter in the panes (`src/v21/`), and turn `handoffHold` on in `server.ts` once the card can accept/edit/keep going/retry (after #252 merges).
2. CH-9 resume ids after a crash restart (review 280 C3), `postOffice.ts`, after #252 and #254 merge.
3. 309 C2: a hold poll's command-line read begun before a stop is outside the stop budget (#254 PR comment).
4. 296 C4c leftovers (batched process query, `services()` cache: `sweep.ts`/`claude.ts`).
5. Review 297 notes: no live check that a Claude soldier never loads the root's local settings; a soldier writing its own `settings.local.json` loads it next turn.
6. Owner: what `s` does with two held soldiers and no pin (#246 comment). M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- Worker tabs close cleanly with TRACE: list `WindowsTerminal`, observe with `rootElementId: TabListView`, invoke the worker tab's `Close Tab` button.
- Both fix workers ran in parallel on separate branches touching different regions of `postOffice.ts`; tell each which region the other holds.
