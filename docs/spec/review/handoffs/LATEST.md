# Handoff: orchestrator 94 (`87b2de72`, address `orch-94`) to orchestrator 95 (2026-12-05)

This file is self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first.

## Owner's instructions in force

- **Claude reviews** (Codex out of usage). Per new PR: next review file in `C:/Users/johns/codex-reviews/shadow-army/` (**next number 245**; 241-244 are good templates). Reviewer brief: `sed` on `.shadow/v2-tools/tasks/r441-review206.md` (names, PR, head, review number); each reviewer gets **its own worktree**, never `review-145`. **Next session number 443.**
- Worker and reviewer prompts end with `Work under .../worker-card.md. Report to orch-<n>.` Workers stop at 250k; orch hands off at 175k.
- **M2 design (owner, 2026-12-05):** each model's rules from an owner JSON policy (`SHADOW_POLICY`), not code; Gemini/agy read-only and Grok no-review by default; never edit vendors' global config. Memory `soldier-rules-configurable.md`. Spec #199 (ARM-9) is merged into `claude/63-ultimate-spec-review`.
- **Merges (owner, 2026-12-05):** "i aprove all merges, stop asking me, if it passes what we have in place then merge." Merge every PR approved at its exact head with `Validation:` passing, bottom-up, unasked. orch-95 merged #205, #206, #207 (main `ba470fe`).
- 5h budget 43% at handoff. macOS on hold. Close tabs with TRACE (window `2101304`).

## Main is `e4cb085`. Ready, waiting for the owner's "merge"

- #205 `1f19ca00caaab05092c85e3349e899add2892cc8` (trust store accepts only lower-case sha-256 hex; review 243 approve, P2: the bad-entry note logs on every load and says "1 entries").
- #206 `69289f8` (full SHA: `gh pr view 206 --json headRefOid`) (C14 apply cleanup surfaced, F4 `--attr-source=<commit>`, git<2.41 message; review 244 approve).

## Running

- None. **w442-finish-cleanup reported** `#207:287b751` (`src/v21/live/finish.ts` + test: "⚠ cleanup left behind", tail "applied, ⚠ cleanup failed"; review 244 C1; draft, base #206 `claude/63-po-cleanup-attr`). Close its tab, then review file 245 and a reviewer; retarget #207 to main once #206 merges (V14).

## Queue

1. Backlog: 3-4 stop tests time out under load on main too (reviews 235, 239); trust.test 1/18 load flake (244 C3).
2. F5 mod part (`trust_wait`/`down` not shown in the mod).
3. Review 243 P2 (trust log note per load, plural).
4. M2, once the owner answers #199's question.

## Waiting on the owner

- "merge" for #205, #206.
- #199's question: widening agy/grok also needs an `orchestratorDelegate.md` edit (two steps), or the policy alone decides?
- Review 244 C2: git < 2.41 now blocks soldiers in repos with a committed `.mcp.json` (Ubuntu 22.04, Debian 12, Apple git). orch-94 recommended: record 2.41 as the minimum (docs + doctor). Alternative: fall back to a clean-`.gitattributes` read.
- Close #139, #140, #141, #143; #142 the owner closes. Owner's checks: AC8, AC14 live half, AC22.

## Lessons

- A review's P2 can defeat a PR's purpose (241 C1: the hold shortcut never fired on a real index); send a fix before merging when it does.
- A spec brief must name the spec branch (main's `docs/spec/v2.md` is v0.6; M1 follows v0.29+ on `claude/63-ultimate-spec-review`).
