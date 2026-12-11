# Handoff: orch-106 (session `e6c4fe38`) to orch-107 (2026-12-11)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-10 late).** Each PR or pushed fix gets a review file `C:/Users/johns/codex-reviews/shadow-army/12-11-2026-codex-review-<n>.md` and an Opus reviewer tab `r<n>-review<pr>`. Brief: copy `r500-review246.md` with sed (replace the reviewer name, PR, review number and head), then `grep` the new brief for the old values: old briefs carried stale heads. Opus high for safety/process/trust code, medium otherwise. Next review file **304**, next worker **w517**, next reviewer **r504**.
- **Always Opus** for workers and self-reviews. The launch prompt says "You may run the spec-reviewer subagent on Opus".
- At most four builders plus reviewers as RAM allows. One vitest at a time per session. Hi timer in every session.
- **Merges:** standing approval, bottom-up, on a reviewer's "no P0/P1 (merge)" at the exact head with a passing `Validation:`. **The classifier allows them now** (orch-105 merged 13 from the Bash tool): `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <full sha>`. Retarget stacked PRs first (V14). Do not delete branches (owner).
- grok: untested (fakes only). Whole-file v1 deletions are a V6 exception.

## Main is `01f2c60`

orch-106 merged #247 (adapters use `CANNOT_LIST`), #248 (checkout `.claude/settings.json` gate, held codex output cap, `background_work` on exit) and #249 (review 302's P2s). No open PR waits; no worker or reviewer runs. orch-106 stopped new work at 5h 95% (reset 09:30 local); after the reset, start queue item 1 (`postOffice.ts` is free).

Open P2s: review 301 C1 (acp `list()` has no test); review 303 C1 (`watch.ts:98` still cites PO-7 for the 16 MiB bound, comment only); `claude.test.ts:1332` live-guardian kill EPERM fails locally on main.

## Queue (bottom-first, no new stacks; `postOffice.ts` is free)

1. Wire the meter into the post office and panes (M4-AC2, AC5); stale-order guard (278 C2); CH-9 resume ids (280 C3).
2. Review 298 P2/P3 follow-ups on the tree hold (the `CANNOT_LIST` part is done, #247): a launch failure reads as "could not be listed"; stop waits about 32 s on a failing first listing. Also 296 C2 and C4c (w511's reply, PR #234 comment 7617390366).
3. Review 297 notes (P2): no live check that a Claude soldier never loads the root's local settings; a soldier that writes its own worktree's `settings.local.json` loads it next turn (ARM-6 audit reports it).
4. Owner: decide what `s` does with two held soldiers and no pin (now it stops neither, #246 comment). M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- A `wt.exe -w 0` launch can land in another Terminal window; find it with `trace_computer_list_windows`. The window title shows the last-active tab, so trust the TabView names, not the title.
- Copying a reviewer brief with sed carries any stale value the old one held (r497 got PR 242 and head `98019fd`). Grep the copy before launching.
- Workers report gaps in other workers' files instead of editing them (w514 did). Hand the gap to the owner of the file as a brief addendum.
