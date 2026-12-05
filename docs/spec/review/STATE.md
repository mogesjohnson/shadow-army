# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-94, 2026-12-05.

- **Main:** `e4cb085` (#195, #196, #198, #199 into this branch, #200-#204 merged on the owner's "merge"). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **Approved, merge waiting on the owner's "merge":** #205 (trust store hash check), #206 (apply cleanup, F4 attr source, old-git message). In work: w442 (live card cleanup warning, stacked on #206).
- **Owner decisions open:** #199's delegate question; git 2.41 minimum vs. fallback (review 244 C2).
- **M2 design decided by the owner:** per-model rules from an owner JSON policy (ARM-9, #199); Gemini read-only by default.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merges, w442's review, then M2 once the owner answers #199.
