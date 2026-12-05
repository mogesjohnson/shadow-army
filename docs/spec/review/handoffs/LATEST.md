# Handoff: orchestrator 89 (`c50af952`, address `orch-89`) to orchestrator 90 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first (orchestrator-only rules, moved out of `MEMORY.md` today).

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR or pushed fix: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy `12-05-2026-codex-review-218.md` up to `## Result`, rewrite table/scope/focus; **next number 219**), reviewer brief by `sed` on `.shadow/v2-tools/tasks/r386-review185.md` (name, PR, review number, head; worktree `review-145`), launch `r<n>-review<pr>` Opus medium. "no P0/P1 (merge)" at the exact head = merge unasked. **Next session number 389.**
- New worker and reviewer prompts end with `Work under C:/Users/johns/projects/AIConnections/.shadow/v2-tools/tasks/worker-card.md. Report to orch-<n>.` (RUNBOOK 0.2 template). Workers stop at **250k**; orch hands off at 175k.
- Tests rule (owner 2026-12-04): workers run only affected tests; each touched test file once, alone, before pushing. `postOffice.test.ts` is now split (#185): `postOffice.{test,write,log,snapshots,recovery}.test.ts` + `postOffice.testutil.ts`; PO-8 tests are in the recovery file.
- **macOS on hold** until the owner's go-ahead. S-10 option B waits for the owner.
- Merge bottom-up, `gh pr ready`, `gh pr merge <n> --merge --match-head-commit <sha>`, then a short PR comment.
- **RAM: two Claude sessions at most** besides the orch. 5h 16% at 02:20Z (window resets ~06:40Z); no new worker at 95%+.
- Close tabs with TRACE (window `2101304`). `foreground_elevated` = an admin window is in front; retry next tick.

## Main is `ae85e0c`

orch-89 merged #183 (`5449bcd`, T1 PO-8, reviews 215/217; P2 build notes in its comment) and #185 (`ae85e0c`, test split, review 218, no findings). Speed-up steps 1-3 done (RUNBOOK `bfbfc57`); step 4 done on our side (`811c7b6`, `MEMORY.md` 8.2 -> 2.6 KB, worker card).

## Running

- **w387-po7-backlog** (Opus medium, session `ad1af771`, worktree `w387-po7-backlog`, branch `claude/63-po7-backlog`): T6, pause every soldier channel while the event backlog is full (`postOffice.ts`, `main.ts`, new `postOffice.backlog.test.ts`). Brief `.shadow/v2-tools/tasks/w387-po7-backlog.md`. When it reports: review 219, merge.

## Waiting on the owner

- Step 4 owner-side savings (~5k/session), in `.shadow/v2-tools/tasks/w388-memory-proposal.md`: disable unused skills and the claude-artifacts / Claude Docs MCP servers for this project; narrow the session-start brief hook (skip for workers) and archive 3 stale second-brain notes; move CLAUDE.md's PR/merge sections to CONTRIBUTING.md; shorten the cockpit advice excerpt. orch-89 told the owner; do not change settings yourself.
- Old PRs: ask the owner to close **#140** and **#141**; #139 after T6 merges (T1+T6 done); #143 after T5; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Queue

1. **S-11 A** (`suggested.md`, `adab0f3`): wire `stop_task` in `src/v2/claude.ts` so the owner's stop ends open background tasks (PO-8). Opus medium. Can start now (no file shared with T6); brief from `new-pr-common.md`.
2. **T5** ARM-7 trust gate in office and server, against #143's C1-C7 (redesign), Opus medium. After T6 (shares `postOffice.ts`).
3. M1b-33b CI matrix without macOS (`.github/workflows/ci.yml`, `vitest.config.ts`), Sonnet medium; can run beside T6. M1b-34b release dry run after it.

## Lessons

- A stale `dist/` launcher makes post office tests refuse ("No containment on Windows ... older SaContain.cs"): `npm run build` first.
- Spec PO-7 is shutdown; the backlog pause has no spec text (T6 records a build note).
- `codex_tick.sh` can fail on GitHub TLS timeouts; rerun next tick. PRs show no CI checks on these branches: merge on review + worker validation, as before.
- `MEMORY.md` has no stray control characters now; edit memories with Python/Write, not `sed` on lines with escapes.
