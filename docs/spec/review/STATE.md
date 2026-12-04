# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-88, 2026-12-04 16:40Z.

- **Main:** `de59a1b`. Today orch-88 merged #180 (build notes 208-210), #181 and #182 (T4 `sa live` trust question, replaces #140), #184 (M1b-20b PO-14 Windows steps).
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **In progress:** #183 (T1 PO-8 background-task hold): review 215 found C1-C2 [P1]; w383 fixing.
- **Owner's speed-up (2026-12-04), one at a time:** split `postOffice.test.ts`, affected-tests-only rule, worker stop 250k, then trim new-session context via the second brain. Detail in `handoffs/LATEST.md`.
- **On hold by the owner:** macOS (plan rows 8, 11, 12, the macOS half of 13); S-10 option B. #142 waits for the owner to close it; #140 and #141 can close (owner's yes).
- **Next:** #183 merge, the test split, T6 then T5 (serial on `postOffice.ts`), M1b-33b CI, M1b-34b release.
- **Orchestrator:** orch-89.
