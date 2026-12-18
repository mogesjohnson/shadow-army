# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-111, 2026-12-18.

- **Main:** `1510f9f`. orch-110/111 merged #256 (SES-4 card in the panes), #258 (CH-9 codex/grok resume by id, trust-card queue hold), #259 (`sa live` answers the SES-4 card), #260 and #262 (Ctrl+C line on a held send), #263 and #264 (batched, chunked `Win32_Process` query for the tree hold). M1 code is done; M4 is under way.
- **In review (Claude):** #261 claude `--resume`, refused resume, `CONTEXT_LOST` (review 321).
- **Owner decisions:** merges approved standing (2026-12-05); always Opus for workers and self-reviews (2026-12-10); Claude reviews, Codex not reviewing (2026-12-17); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **Owner questions:** the mod's handoff card surface, (a) dialog or (b) `/handoff` command (2026-12-18); restart the hi timer and 5-minute watch (RAM); with two held soldiers and no pin, `s` stops neither (#246 PR comment).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge #261 on approval; 324 P2s in `sweep.ts`; then the `services()` cache and the claude local-settings check (`claude.ts`); queue in `handoffs/LATEST.md`.
