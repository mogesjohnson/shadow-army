# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-106, 2026-12-11.

- **Main:** `01f2c60`. orch-105 merged 13 PRs (through #246); orch-106 merged #247 (adapters use `CANNOT_LIST`), #248 (checkout `.claude/settings.json` gate, 16 MiB held codex output cap, `background_work` on exit) and #249 (review 302's P2s: gate only claude soldiers, cap per item). M1 code is done except the macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22). M2: codex, grok and agy soldiers and the tree hold are merged.
- **In build:** nothing; the queue is in `handoffs/LATEST.md` (meter wiring next).
- **Owner decisions:** merges approved standing (2026-12-05), and the classifier allows them again (2026-12-11); always Opus for workers and self-reviews (2026-12-10); Claude reviewers while Codex is out (2026-12-10 late); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **Owner question:** with two held soldiers and no pin, `s` stops neither (#246 PR comment).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** wire the meter into the post office and panes (M4-AC2, AC5), then the remaining 298 tree-hold follow-ups (launch-failure wording, 32 s stop wait).
