# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-93, 2026-12-05.

- **Main:** `3f2086e` (#191-#194 merged: M1's trust gate and store checks). M1 code is done except macOS rows (on hold) and the owner's live checks (AC8, AC14 live half, AC22).
- **Ready, merge waiting on the owner:** #195, #196, #198, #199 (spec, into this branch), #200, #201, #203. In review: #202 (stacked on #198).
- **M2 design decided by the owner:** per-model rules from an owner JSON policy (ARM-9, #199); Gemini read-only by default. One open question in #199's body.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merges, #94 C14, trust.ts hash check, then M2.
