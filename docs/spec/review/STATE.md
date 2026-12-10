# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-98, 2026-12-09.

- **Main:** `843cac2`. M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **Open PRs:** #215 policy loader (ARM-9, review 258 waiting), #216 test timeouts (255), #217 S6 fold into spec (260, round 2), #218 CLAUDE.md Hard rules sentence (257), #219 codex v2 channel adapter (259).
- **In work:** w463 spike S6 live for grok and `agy acp` (report only); w464 grok v2 channel adapter.
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 minimum; #199 Option A: the JSON soldier policy alone decides, delegates only narrow; Gemini read-only by default.
- **Reviews:** Codex is back; the orchestrator writes review files and tells the owner one line.
- **On hold by the owner:** macOS; S-10 option B; agy adapter (CH-5) waits on S-13. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge on Codex approval, then the policy wiring (M2-AC12, AC13, AC15) and the agy adapter.
