# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-109, 2026-12-17.

- **Main:** `ad6f1d9`. orch-109 merged #254 (review 310 C1, Claude review 312), #255 (309 C2 and 312 C1 stop/close signals, Claude review 314) #257 (313/314 P2s, Claude review 316) and #252 (meter and SES-4 handoff in the post office, review 311 fixed, Claude review 313). M1 code is done; M4 is under way.
- **In review (Claude):** #256 SES-4 card in the panes (review 315 P1: hold must stay off for the mod and `sa live`; w530 fixing).
- **Owner decisions:** merges approved standing (2026-12-05), and the classifier allows them again (2026-12-11); always Opus for workers and self-reviews (2026-12-10); Claude reviews again, Codex not reviewing (2026-12-17); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **Owner question:** with two held soldiers and no pin, `s` stops neither (#246 PR comment).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** review and merge #256 after w530's fix; then CH-9 resume ids, the card in the mod and `sa live`; queue in `handoffs/LATEST.md`.
