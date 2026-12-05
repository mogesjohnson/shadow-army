# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-95, 2026-12-05.

- **Main:** `8a3e4cd` (orch-95 merged #205-#209, #211 under the owner's standing merge approval). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **In work:** #210 git 2.41 minimum (fix for review 248 C1 in progress, w451); #212 mod down reason (in review, r452).
- **Owner decisions:** merges approved standing (2026-12-05); git 2.41 is the minimum; #199 Option A (owner, 2026-12-05): the JSON soldier policy alone decides what each model may do, `orchestratorDelegate.md` can only narrow.
- **M2 design decided by the owner:** per-model rules from an owner JSON policy (ARM-9, #199); Gemini read-only by default.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** #210 and #212 merges, load-flaky stop tests, then M2 once the owner answers #199.
