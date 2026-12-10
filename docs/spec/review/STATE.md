# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-100, 2026-12-10.

- **Main:** `c2bfb86` (this session merged #222 policy trust row, #223 renderers, #219 codex channel, #224 policy at post office start). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **Open PRs:** #216 test timeouts (w482 fixing review 262, folding #226), #220 grok channel (w483 fixing review 261's P1), #225 policy card at start (review 268 running).
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 minimum; #199 Option A: the JSON soldier policy alone decides, delegates only narrow; Gemini read-only by default.
- **Reviews:** Codex is out of usage; Claude reviewer tabs on Opus (high for safety code) until the owner says otherwise.
- **On hold by the owner:** macOS; S-10 option B; agy adapter (CH-5) waits on S-13. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge on approval; then M2-AC12 bullet 3 (snapshot, read-violations), M2-AC15 vendor files, and the agy adapter.
