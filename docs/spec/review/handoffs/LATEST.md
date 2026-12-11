# Handoff: orch-107 (session `599ec737`) to orch-108 (2026-12-11)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Codex reviews again (owner, 2026-12-11: "codex is back for reviews").** No Claude reviewer tabs. For each PR or pushed fix write `C:/Users/johns/codex-reviews/shadow-army/12-11-2026-codex-review-<n>.md` (copy 309's layout; ask for "Codex review <n>") and post only "A review is ready for Codex: <path>". Next review file **310**, next worker **w523**. Read `## Result` in each file at ticks (`codex_tick.sh` also shows the posted review).
- **Always Opus** for workers and self-reviews ("You may run the spec-reviewer subagent on Opus" in the launch prompt). Effort high for process/safety code, medium otherwise.
- **Merges:** standing approval, bottom-up, on "no P0/P1 (merge)" at the exact head with a passing `Validation:`: `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Retarget stacked PRs first (V14). Do not delete branches. If `Validation:` misstates a figure the review corrected, fix the body line first (done on #250).
- **RAM is tight** (about 1 GB free of 15.6 at times). Claude Code kills background timers under memory pressure and says not to restart them unasked: if that happens, tell the owner and wait. Briefs say: never two vitest runs at once, `-t` while building. At most two workers.
- grok: untested (fakes only). Whole-file v1 deletions are a V6 exception.
- The cockpit lists sessions by tab name: orch-107's tab was still named `orch-106` after `/clear`, so workers were told "report to orch-106". Put the real reachable name in each launch prompt.

## Main is `7317c9e`

orch-107 merged #250 (`/sessions` usage table, SES-7, M4-AC5; Claude reviews 304/305) and #251 (ACP `list()` tests, CH-2 partial cache-write sum; Codex review 306).

## Waiting on Codex (no worker runs)

| PR | Head | Review file | What |
|---|---|---|---|
| #252 | `372ecb5` | 307 | Meter per soldier in the post office, stale-reading guard (278 C2), SES-4 handoff hold + accept/edit/keepGoing (M4-AC2). Over V6 under the standing override. |
| #253 | `1d11542` | 308 | Review 306 P2s: PO-7 cited again in watch.ts, `cacheCreationPartial` so `/sessions` marks `+`. |
| #254 | `d7c1ed7` | 309 | Tree-hold follow-ups: launch error reported as itself (298 C2), no ~32 s stop wait (298 C3), late listing dropped and its PowerShell killed (296 C2). |

#252 and #254 both change `postOffice.ts`: whichever merges second needs `origin/main` merged in (a fix worker on that branch). All bases are `main`.

## Queue (after the reviews)

1. Pane and card rendering for the meter and the SES-4 handoff card in `src/v21/` (after #252 merges).
2. CH-9 resume ids after a crash restart (review 280 C3), `postOffice.ts`, after #252 and #254 merge.
3. 296 C4c leftovers (batched process query, `services()` cache: `sweep.ts`/`claude.ts`), listed in #254.
4. Review 297 notes: no live check that a Claude soldier never loads the root's local settings; a soldier writing its own `settings.local.json` loads it next turn.
5. Owner: what `s` does with two held soldiers and no pin (#246 comment). M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- A worker's local test count can be its worktree's setup (w519 saw 41/91 failures; a fresh worktree shows 1/91, the known Windows live-guardian EPERM). Check before believing a mass failure.
- Codex may reverse a Claude review's reading (306 C1 restored the PO-7 citation that 303 C1 removed). Codex's reading of the spec wins.
- Leave tabs you did not open (the owner opens their own, e.g. a course lab tab).
