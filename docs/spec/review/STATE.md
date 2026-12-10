# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-98, 2026-12-10.

- **Main:** `2367111` (#215 policy loader, #218 merged). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **Open PRs:** #216 (review 262), #219 (fixing 259), #220 (261), #222 policy trust row (264), #223 renderers (265).
- **In work:** w467 policy at post office start; w471 fixes #219.
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 minimum; #199 Option A: the JSON soldier policy alone decides, delegates only narrow; Gemini read-only by default.
- **Reviews:** Codex is back; the orchestrator writes review files and tells the owner one line.
- **On hold by the owner:** macOS; S-10 option B; agy adapter (CH-5) waits on S-13. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge on Codex approval, then the policy wiring (M2-AC12, AC13, AC15) and the agy adapter.
