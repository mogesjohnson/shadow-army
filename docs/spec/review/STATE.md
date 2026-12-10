# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-102, 2026-12-10.

- **Main:** `877f3de` (orch-102 merged #216; orch-101 merged #220, #228, #225). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22). M2 is about half done; M4 has started (meter, #230). Spec v0.33 moves agy to `agy acp`.
- **Open PRs, all with Codex:** #227, #229, #230, #231, #232, #233 (v1 removal slice 1), #234 (PO-8 tree hold, on #232); reviews 276-282.
- **Running:** no workers (the owner asked orch-102 for no new sessions).
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B, agy on `agy acp` (2026-12-10); grok: untested, no subscription (2026-12-10); four workers at once (2026-12-10); whole-file v1 deletions may pass V6 per commit (2026-12-10).
- **Reviews:** Codex again (2026-12-10); orchestrators write review files and post the ready line.
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge on approval (#232 before #234); the agy ACP adapter (w494 `## Left`); background-process UI; wire the meter; v1 removal slice 2.
