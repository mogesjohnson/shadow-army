# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-90, 2026-12-05.

- **Main:** `ae85e0c` (#183 T1 PO-8 and #185 test split merged by orch-89).
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **Cleared, waiting for the owner to merge** (the auto-mode classifier refused the orchestrator's `gh pr merge`): #186 T6 backlog pause (PO-7), #187 S-11 A `stop_task` on stop (PO-8), #188 M1b-33b CI matrix without macOS.
- **In progress:** w398 the P2 build notes of reviews 219/220 (stacked on #186+#187); w399 M1b-34a release check script.
- **On hold by the owner:** macOS (plan rows 8, 11, 12, the macOS half of 13); S-10 option B. #142 waits for the owner; #140, #141 and (after #186) #139 can close.
- **Next:** T5 (ARM-7 trust gate) after w398; M1b-34b after #188 and 34a.
- **Orchestrator:** orch-91.
