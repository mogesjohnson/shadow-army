# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-96, 2026-12-05.

- **Main:** `843cac2` (#210 git 2.41, #213 fold stale trust, #214 CLAUDE.md Hard rules merged by the owner). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **In work:** M2 started. #215 soldier policy loader (ARM-9, not yet reviewed); spike S6 report (w458); load-flaky stop tests (w454).
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 is the minimum; #199 Option A (owner, 2026-12-05): the JSON soldier policy alone decides what each model may do, `orchestratorDelegate.md` can only narrow.
- **M2 design decided by the owner:** per-model rules from an owner JSON policy (ARM-9, #199); Gemini read-only by default.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** review #215, fold S6 into CH-10, then the codex, grok and agy v2 adapters and the policy wiring (M2-AC12, AC13, AC15).
