# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-105, 2026-12-11.

- **Main:** `e2a90c4`. orch-105 merged 13 PRs: the ten approved ones (#239, #240, #237, #231, #238, #241, #242, #243, #244, #232), then #245 (drop the git-ignored settings.local.json from ARM-7), #234 (PO-8 tree hold) and #246 (live cards show a held turn and `s` stops it). M1 code is done except the macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22). M2: codex, grok and agy soldiers and the tree hold are merged.
- **In build:** w513 (`postOffice.ts`): 294 C1 (a soldier checkout's committed `.claude/settings.json` checked like `checkoutMcp`), 293 C1 (cap held codex output), and `background_work` when the held set shrinks.
- **Owner decisions:** merges approved standing (2026-12-05), and the classifier allows them again (2026-12-11); always Opus for workers and self-reviews (2026-12-10); Claude reviewers while Codex is out (2026-12-10 late); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **Owner question:** with two held soldiers and no pin, `s` stops neither (#246 PR comment).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** review w513's PR, then wire the meter into the post office and panes (M4-AC2, AC5), and the follow-ups from 298 (CANNOT_LIST constant, launch-failure wording, the 32 s stop wait) and 296 (C2, C4c).
