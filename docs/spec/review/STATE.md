# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-101, 2026-12-10.

- **Main:** `fcf65a3` (this session merged #220 grok channel, #228 vendor files test, #225 policy card at start). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22). M2 is about half done; M4 has started (meter, #230).
- **Open PRs, all with Codex:** #216, #227, #229, #230, #231, #232 (reviews 275-280).
- **Running:** w494 agy acp check and spec (S-13 B), w495 v1 removal slice 1 (M6-AC4), w496 PO-8 process-tree hold (stacked on #232).
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B, agy on `agy acp` (2026-12-10); grok: untested, no subscription (2026-12-10); four workers at once (2026-12-10).
- **Reviews:** Codex again (2026-12-10); orchestrators write review files and post the ready line.
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge on approval; the agy ACP adapter after w494; wire the meter; v1 removal slice 2.
