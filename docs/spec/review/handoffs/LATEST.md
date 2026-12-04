# Handoff: orchestrator 89 (`c50af952`, address `orch-89`) to orchestrator 90 (2026-12-04)

This file is self-contained: do not read older handoffs. The owner said "stop work" at ~16:57Z; orch-89 stopped its timers and wrote this.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR or pushed fix: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-04-2026-codex-review-217.md` up to `## Result`, rewrite table/scope/focus; **next number 218**), reviewer brief by `sed` on `.shadow/v2-tools/tasks/r384-review183.md` (name, PR, review number, head; worktree `review-145` or `review-146`, keep them apart), launch `r<n>-review<pr>` Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked. **Next session number 385.**
- **macOS on hold** until the owner's go-ahead (also in every brief). S-10 option B waits for the owner.
- Merge bottom-up, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`, then a short PR comment (verdict, P2s kept as build notes).
- **RAM: two Claude sessions at most** besides the orch. 5h was ~70% at 16:55Z (window resets 14:10Z); no new worker at 95%+.
- Close tabs with TRACE (window `2101304`), as RUNBOOK 0.2. If an act fails with `foreground_elevated`, an admin window is in front: retry at the next tick.

## Main is `de59a1b`

## Running

- **r384-review183** (Opus medium, session `46f4...`, worktree `review-145`): round-2 review 217 of **#183** (T1 PO-8, head `b3ae1cf`, w383-fix183's fix of review 215 C1/C2; w383's tab is closed). Brief `.shadow/v2-tools/tasks/r384-review183.md`. When it reports: "no P0/P1 (merge)" at `b3ae1cf` = merge #183, then step 1 below; P0/P1 = a fix worker (brief per `codex-fix-common.md`), then review 218.

## Queue (owner's speed-up, one step at a time, in this order)

1. **Split `src/v2/postOffice.test.ts`** into several files by area (startup, restart, containment, snapshots, background work/PO-8), no behavior change, Sonnet low or Haiku low. After #183 merges.
2. **Test rule:** workers run only affected tests while building; the whole post office suite once before pushing, alone, or leave it to CI. Put it in `new-pr-common.md`, `codex-fix-common.md`, RUNBOOK 0.3.
3. **Worker stop 150k -> 250k** (owner said yes). RUNBOOK 0.1/0.2/0.3 and memories `worker-limits-rule`, `context-check-before-agents`, `work-runbook-trigger`. Orch limit stays 175k.
4. **Context cleanup** for new sessions: one-page worker card, move orch-only lines out of `MEMORY.md` into one second-brain note, narrow the session-start brief hook. Measure the first request first (jsonl `usage` of request 1).
5. **T6** PO-7 pause output on backlog (`postOffice.ts` + its test file), Opus medium. After step 1.
6. **S-11 A** (orch-89 chose, `adab0f3`): wire `stop_task` in `src/v2/claude.ts` so the owner's stop ends open background tasks. After T6.
7. **T5** ARM-7 trust gate in office and server, against #143's C1-C7 (redesign), Opus medium.
8. M1b-33b CI matrix without macOS (`ci.yml`, `vitest.config.ts`), Sonnet medium; can run beside T6. M1b-34b release dry run after it.
9. Old PRs: ask the owner to close **#140** and **#141**; #139 after T1+T6; #143 after T5; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Lessons

- A stale `dist/` launcher makes every post office test refuse ("No containment on Windows ... older SaContain.cs"): `npm run build` in the worktree first.
- `postOffice.test.ts` full runs take ~55 min under load; 60 s timeouts pass alone. Never block a merge on them without a rerun alone.
- `codex_tick.sh` can fail on GitHub TLS timeouts; rerun at the next tick.
