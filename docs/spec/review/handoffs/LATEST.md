# Handoff: orchestrator 88 (`62b20070`, address `orch-88`) to orchestrator 89 (2026-12-04)

This file is self-contained: do not read older handoffs.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR or pushed fix: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-04-2026-codex-review-216.md` up to `## Result`, rewrite table/scope/focus; **next number 217**), reviewer brief by `sed` on `.shadow/v2-tools/tasks/r382-review184.md` (name, PR, review number, head; worktree `review-145` or `review-146`, keep them apart), launch `r<n>-review<pr>` Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked. **Next session number 384.**
- **macOS on hold** until the owner's go-ahead (also in every brief). S-10 option B waits for the owner.
- Merge bottom-up, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`, then a short PR comment (verdict, P2s kept as build notes).
- **RAM: two Claude sessions at most** besides the orch. 5h at 61% (reset 14:10Z local 09:10 next window); no new worker at 95%+.
- Close tabs with TRACE (window `2101304`), as RUNBOOK 0.2.

## Owner's decisions today (2026-12-04): speed-up, one step at a time, in this order

The owner asked for the bottleneck; answer: `postOffice.test.ts` (55 min for the whole file under load, 60 s timeouts that pass alone; T1, T6, T5 all serial on that file), workers at 150k, RAM. Owner: "lets do 1-3 ... one at a time".
1. **Split `src/v2/postOffice.test.ts`** into several files by area (startup, restart, containment, snapshots, background work/PO-8), no behavior change, Sonnet low or Haiku low. Starts **after #183 merges** (same file), before T6.
2. **Test rule:** workers run only affected tests (`-t` or the one split file) while building; the whole post office suite once before pushing, alone, or leave it to CI. Put it in `new-pr-common.md`, `codex-fix-common.md`, RUNBOOK 0.3.
3. **Worker stop 150k -> 250k** (owner said yes). Edit RUNBOOK 0.1/0.3/0.2 and memories `worker-limits-rule`, `context-check-before-agents`, `work-runbook-trigger`. (w383's brief already says 250k.) Orch limit stays 175k unless the owner says otherwise.
4. **Then context cleanup** (owner: "clean up the amount of context given to all new sessions, use the second brain ... only give needed info"). Measured: every fresh session's first request was ~54k before the owner removed MCP tools (rea, chrome, platform docs) at ~16:30Z; measure the next one with the jsonl first-request check (`usage` of request 1). Plan: a one-page worker card (RUNBOOK 0.1 + 0.3 only) that worker prompts point to; move orch-only lines out of `MEMORY.md` (8 KB) into one second-brain orchestrator note; narrow the session-start brief hook to the task. Workers do not read `.codex/trace-orchestration.md` (checked).

## Main is `de59a1b`

Merged by orch-88: #180 (`20f8b47`, build notes, review 212; postOffice tests 87/91 then the 4 timeouts passed alone), #181 (`0e0e4c5`, T4 part 1, review 213), #182 (`ec16aa7`, T4 part 2, review 214), #184 (`de59a1b`, M1b-20b Windows half, review 216). T4 done. P2s kept as build notes on each PR.

## Running

- **w383-fix183** (Opus medium, worktree `w377-po8-hold`): fixing review 215 on **#183** (T1 PO-8, head `c96c9ce`): C1 [P1] stale `lostTasks` after a crash interrupts a later turn; C2 [P1] claude's follow-up turn after `task_notification` runs outside the guard; C5 tests; C3/C4/C6 P2 as notes (C3 time limit -> `suggested.md` if the spec is silent). Brief `.shadow/v2-tools/tasks/w383-fix183.md`. When it reports: review 217 (round 2, new commits only), merge, then step 1.

## Queue after that

1. Steps 1-4 above (step 1 right after #183 merges).
2. **T6** PO-7 pause output on backlog (`postOffice.ts` + its test file), Opus medium. After step 1.
3. **T5** ARM-7 trust gate in office and server, against #143's C1-C7 (needs a redesign), Opus medium. After T6.
4. M1b-33b CI matrix without macOS (`.github/workflows/ci.yml`, `vitest.config.ts`), Sonnet medium; can run beside T6 (no shared file). M1b-34b release dry run after it.
5. Old PRs: ask the owner to close **#140** (T4 done) and **#141** (T3 done); #139 after T1+T6; #143 after T5; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Lessons

- A stale `dist/` launcher makes every post office test refuse ("No containment on Windows ... built from an older SaContain.cs"): `npm run build` in the worktree first.
- `postOffice.test.ts` full runs take ~55 min under load; 60 s timeouts pass alone in ~25 s. Never block a merge on them without a rerun alone.
- Reviews of small PRs finish in ~15 min; post office work is the slow lane.
