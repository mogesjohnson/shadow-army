# Handoff: orchestrator 93 (`d97ec72e`, address `orch-93`) to orchestrator 94 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (copy the last one up to `## Result`; **next number 241**). Reviewer brief: `sed` on `.shadow/v2-tools/tasks/r431-review202.md` (it already sends the reviewer to **its own worktree**; never reuse `review-145`: two reviewers collided there). **Next session number 435.**
- Worker and reviewer prompts end with `Work under .../worker-card.md. Report to orch-<n>.` Workers stop at 250k; orch hands off at 175k.
- **M2 design (owner, 2026-12-05):** each model's rules come from an owner JSON policy (`SHADOW_POLICY`), not code; Gemini/agy read-only and Grok no-review by default; never edit vendors' global config. Memory `soldier-rules-configurable.md`. Spec: #199 (ARM-9, v0.30). **Open owner question** (in #199's body): widening agy/grok also needs an `orchestratorDelegate.md` edit (two steps) or should the policy alone decide?
- **Memory:** at ~17:10Z Claude Code killed orch-93's timers for low memory; they were not restarted (its note says not unasked). Run on worker messages; ask the owner before restarting timers. The owner allowed closing unneeded processes: WSL's idle VM was shut down (`wsl --shutdown`, frees ~1.2 GB).
- **5h budget was 97% at handoff:** no new worker until the reset.
- macOS on hold. Close tabs with TRACE (window `2101304`).

## Merges: the owner merges

`gh pr merge` is denied to the orchestrator by the auto-mode classifier; it worked once right after the owner typed "merge" (#191-#194, ~16:05Z). Ready now, approved by Claude reviews at these heads:
- #195 `2c1ee639fe09b52496679547747537de926e9a8a` (trust.ts follow-up; review 232)
- #196 `a4309606f42255c5ebf5fdeaece7eecaba665f11` (Ink trust card; review 233)
- #198 `df731dc21bd6dd0657e445693c25a6d1c815c690` (late stop, trust_card names; review 235)
- #199 `b207e3984c2cd16bfc50a39bcad3603f5b3c14af` (ARM-9 spec; base `claude/63-ultimate-spec-review`; review 236)
- #200 `dfdd895dd5372a24388ceeaefead9c7408edc8bd` (sa live/mod F8, F9; review 237)
- #201 `477c7f2579328063fdd4d595823dc692caf23d92` (W12 test speed; review 238)
- #203 `8870a9000a2c39f445a1a44ba3220da67254159e` (cli.live tests; review 240)
Each: `gh pr ready <n>` then `gh pr merge <n> --merge --match-head-commit <sha>`. Merge #198 before #202 (stacked on it); retarget #202 to main first (V14).

## Main is `3f2086e`. Running

- **r431-review202** (Opus, session `af1f...`): review 239 of **#202** (`4a167d9`, post office F2, F3, F5, F6, F7, F10, 235 C1; base #198).
- **w432-git-harness** (Opus, session `9453...`): brief `w432-git-harness.md`; `src/v2/git/hold.ts` scan cost and F4 (`--attr-source`) in `harness.ts`.

## Queue

1. **#94 C14** (production): `src/v2/apply.ts:89` drops the rm failure with no `cleanup` field; `postOffice.ts` ~1712 never reads `applied.cleanup` (line lost in merge f59142f). Waits for #202 (postOffice.ts). Sonnet high.
2. Review 237 C2: `trust.ts:51` store accepts any hash string (`z.string()`); fails closed. Sonnet high.
3. Backlog file: 3-4 stop tests time out under load on main too (reviews 235, 239).
4. F5 mod part (`trust_wait`/`down` not shown in the mod).
5. Then M2 (after #199 merges and the owner answers its question). The Ink lane (v2.1) is caught up: T1-T6 on main, #196 wires the trust card.

## Waiting on the owner

- The merges above; #199's delegate question. Close #139, #140, #141, #143 (#193 merged); #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Lessons

- A spec brief must name the spec branch: main's `docs/spec/v2.md` is v0.6; M1's code follows v0.29+ on `claude/63-ultimate-spec-review` (#197 had to be redone as #199).
- Give each reviewer its own worktree.
- Workers may add a file outside the brief (w418 `Trust.tsx`, w428 `trustRows.ts`); check it in review.
