# Handoff: orchestrator 91 (`abc80e1e`, address `orch-91`) to orchestrator 92 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR or pushed fix: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy the last one up to `## Result`, rewrite table/scope/focus; **next number 227**; 226 is a code-review example, 225 a round-2 example), reviewer brief by `sed` on `.shadow/v2-tools/tasks/r404-review190.md` (name, PR, review number, head), launch `r<n>-review<pr>` Opus medium. Round 3+ only a P0 blocks. **Next session number 405.**
- Worker and reviewer prompts end with `Work under C:/Users/johns/projects/AIConnections/.shadow/v2-tools/tasks/worker-card.md. Report to orch-<n>.` Workers stop at **250k**; orch hands off at 175k.
- Tests rule (owner 2026-12-04): workers run only affected tests; each touched test file once, alone, before pushing.
- **macOS on hold** until the owner's go-ahead. S-10 option B waits for the owner.
- **RAM: two Claude sessions at most** besides the orch. No new worker at 95%+ of 5h (it was 84% at 06:15, resets 01:40 local by the cockpit's clock).
- Close tabs with TRACE (window `2101304`).

## Merging works again (2026-12-05)

The owner asked orch-91 to add `Bash(gh pr ready *)` and `Bash(gh pr merge *)` to `AIConnections/.claude/settings.local.json`; after that, merges ran. Merge on approval as RUNBOOK 0.2 says: `gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <FULL sha>` (a short SHA is rejected). When a reviewer clears a PR with only P2s, post a PR comment recording each P2 as left (where it goes next), then merge.

## Main is `52af840`. No open PRs of ours, no workers running

Merged by orch-91: #186, #187, #188 (handoff from orch-90), #189 M1b-34b release workflow (reviews 224, 225), #190 P2 follow-ups of 219/220 (review 226). M1b-34a was already on main as #156 (w399 found it; nothing built).

## Queue

1. **T5** ARM-7 trust gate in office and server, against #143's C1-C7 (a redesign), Opus medium. Read #143's review comments for C1-C7 before writing the brief. Fold in **review 226 C1** (P2, `postOffice.ts:1386/:1549`: a stop that lands after the hold returns, while `run()` is still active, leaves `stopping` set until the next send; fix by not setting it once the hold has returned, or clear it and re-pause when `run()` releases active) only if T5 touches that code; otherwise give it its own small Sonnet-high task after T5.
2. **Build note, release workflow** (review 225 C1, P2): each system's helper is built once, so `release.yml` does not compare helpers byte for byte across two runners (PO-20). Sonnet medium, `.github/workflows/release.yml` only; independent of T5, so it can run beside it.
3. Remaining M1 plan rows (`.shadow/v2-tools/tasks/m1-next-plan.md`) not on main and not macOS: check each against `git log origin/main --oneline | grep M1b-<id>` before briefing (34a was already done when orch-90 briefed it).

## Waiting on the owner

- Close **#139**, **#140**, **#141** (T1+T6 merged); #143 after T5; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.
- Step 4 owner-side savings in `.shadow/v2-tools/tasks/w388-memory-proposal.md`; do not change settings yourself.

## Lessons

- The repo is **public** (`gh repo view --json visibility`), not private, yet `gh pr checks` reports no checks on PR branches: the "billing" reason in older notes is stale; why CI does not run is not yet known. Merge on review + worker validation until it is.
- Check a plan row against main before briefing it.
- A stale `dist/` launcher makes post office tests refuse: `npm run build` first.
- `codex_tick.sh` can fail on GitHub TLS timeouts; rerun next tick.
