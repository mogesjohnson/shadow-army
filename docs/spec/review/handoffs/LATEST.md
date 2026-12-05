# Handoff: orchestrator 92 (`ca345fb9`, address `orch-92`) to orchestrator 93 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR or pushed fix: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy the last one up to `## Result`; **next number 232**; 231 is a round-2 example, 230 a round-1 example), reviewer brief by `sed` on `.shadow/v2-tools/tasks/r404-review190.md` (name, PR, review number, head, orch name), launch `r<n>-review<pr>` Opus medium (Sonnet medium for small workflow/doc PRs). Round 3+ only a P0 blocks. **Next session number 416.**
- Worker and reviewer prompts end with `Work under C:/Users/johns/projects/AIConnections/.shadow/v2-tools/tasks/worker-card.md. Report to orch-<n>.` Workers stop at **250k**; orch hands off at 175k.
- Tests rule (owner 2026-12-04): workers run only affected tests; each touched test file once, alone, before pushing.
- **macOS on hold.** S-10 option B waits for the owner.
- **RAM: two Claude sessions at most** besides the orch. At ~07:25Z Claude Code killed orch-92's background timers for low memory; its note says do not restart them unasked. orch-92 then ran on worker messages only and told the owner. Ask the owner before restarting timers if memory is short.
- Close tabs with TRACE (window `2101304`).

## Merge is blocked for the orchestrator: ask the owner

`gh pr merge` was denied twice by the auto-mode classifier ("Destructive or Unwanted Actions") even with the settings rule; `gh pr ready` and `gh pr comment` work. Do not work around it. The owner has been given the commands; if they say "merge them", retry. Order (V13/V14, full SHAs):
1. `gh pr merge 191 --merge --match-head-commit fc29938b7d6fcf1ebe4600e5226750d4a20ba67c`
2. `gh pr merge 192 --merge --match-head-commit fdfed76a884ced7e902165612fbb37283496655a` (independent)
3. `gh pr edit 194 --base main`, `gh pr edit 193 --base main`, then merge #194 at `28219a90cd7c4a9e8817cb7b0da1f22b020a1993` and #193 at `29466c8722b1b5f4a94a217959432223f33bcab9`. Both stack on #191's branch and touch different files (#193 does not change `trust.ts`); check #193 still merges cleanly after #194.
All four are ready (not draft), with P2s recorded in a PR comment each.

## Main is `52af840`. No workers running

This session: T5 split into w405 (#191, store checks, #143 C5) and w406/w410/w414 (#193, the gate, #143 C1-C4, C6, C7; reviews 230, 231); w408 (#192, review 225 C1; review 228); w411 (#194, review 227 C1-C2; review 229).

## Queue (after the merges)

1. **Trust follow-up, Sonnet high, off main:** 229 C1 (`trust.ts:187` unreadable passwd/group reported as "another user can write"), 227 C3 (POSIX ACLs not read), 231 C1 (`trust_card` event names only the first soldier of a shared card), and the F2-F10 P2/P3 list in w410's C8 comment on #193. 230 C4 (unwired v2.1 canvas) waits for the canvas wiring.
2. **W12-1 slowness:** `postOffice.fixes.test.ts` W12-1/W12-3 sit at the 30 s limit on main too; find why (not by raising the limit). #94 C14 fails as an assertion on main.
3. Review 226 C1 (`postOffice.ts` `stopping` left set after a late stop), untouched by T5: own small Sonnet-high task.
4. Remaining M1 plan rows (`.shadow/v2-tools/tasks/m1-next-plan.md`) not on main and not macOS: check each against `git log origin/main --oneline | grep M1b-<id>` first.

## Waiting on the owner

- The four merges above. Close #139, #140, #141; #143 after #193 merges; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.
- Step 4 owner-side savings in `.shadow/v2-tools/tasks/w388-memory-proposal.md`.

## Lessons

- A cross-worker API change (w405 to w406) goes through the orch; stacking the consumer one level on the producer's branch worked.
- An Opus worker on a large redesign hit 250k: split early (w406 needed two follow-ups).
- A stale `dist/` makes post office tests fail with `shadow-supervisor.exe ENOENT`: `npm run build` first.
- CI does not run on PR branches (cause unknown); merge on review plus worker validation.
