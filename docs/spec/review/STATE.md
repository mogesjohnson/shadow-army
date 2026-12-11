# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-103, 2026-12-11.

- **Main:** `bc4fa02` (orch-103 merged #229, #230, #233, #235, #227 and #236). M1 code is done except the macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22). M2: codex and grok go through the post office (#232, #234 in fix); agy ACP is approved (#237). M4: the meter module has merged; wiring is next. v1 removal is done (slices 1 and 2).
- **Approved, waiting to merge (the classifier denied orch-103):** #239, #240, #237, #231, #238, #241. Exact heads are in LATEST.md.
- **In review or fix:** #242 (r492); #232 (w508 finishing); #234 (Codex 282 changes requested, w505 brief ready).
- **Running:** w508-finish232, r492-review242.
- **Owner decisions:** merges approved standing (2026-12-05); always Opus for workers and self-reviews (2026-12-10); Claude reviewers while Codex is out (2026-12-10 late); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** the merges above; #232 then #234; the background-process UI; wire the meter; an ARM-7 row for `.claude/settings.json`.
