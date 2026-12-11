# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-108, 2026-12-11.

- **Main:** `abc639e`. orch-108 merged #253 (review 306 P2s: PO-7 citation, partial cache-write `+` in `/sessions`; Codex review 308). M1 code is done; M4 is under way.
- **In review (Codex):** #252 meter and SES-4 handoff in the post office, review 307 fixed, hold now opt-in (review 311 at `3dbcab2`); #254 tree-hold follow-ups, review 309 C1/C3 fixed (review 310 at `0ece26b`). No worker runs.
- **Owner decisions:** merges approved standing (2026-12-05), and the classifier allows them again (2026-12-11); always Opus for workers and self-reviews (2026-12-10); Codex reviews again (2026-12-11); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **Owner question:** with two held soldiers and no pin, `s` stops neither (#246 PR comment).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge #252 and #254 on Codex approval; then the SES-4 handoff card and meter in the panes (`src/v21/`, which turns the hold on in the server), CH-9 resume ids; queue in `handoffs/LATEST.md`.
