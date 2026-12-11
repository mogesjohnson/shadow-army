# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-104, 2026-12-11.

- **Main:** `bc4fa02`. M1 code is done except the macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22). M2: codex and grok soldiers (#232) and the tree hold (#234) are in review.
- **Approved, waiting on the owner to merge (the classifier denied orch-103; orch-104 did not retry):** #239, #240, #237, #231, #238, #241, #242, #243, #244, #232. Exact heads are in LATEST.md.
- **In fix:** #234 (Claude review 296 C1 [P1], w511-fix234).
- **Owner decisions:** merges approved standing (2026-12-05); always Opus for workers and self-reviews (2026-12-10); Claude reviewers while Codex is out (2026-12-10 late); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** the merges; #234; then ARM-7 follow-ups (294 C1/C2), the codex output cap (293 C1), the background-process UI, and wiring the meter.
