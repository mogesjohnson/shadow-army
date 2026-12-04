# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-87, 2026-12-04 14:25Z.

- **Main:** `409cd27`. Today orch-87 merged #175 (Ink T5 summary/ledger), #177 (Ink T6 replay), #176 (build notes 197/198/205), #178 (review 189 C2-C3, Windows containment refusal), #179 (re-plan T2 helper-process event writes, T3 worktree list without -z). Ink live wiring is complete.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **In progress:** #180 (build notes 208-210) in review 212; re-plan T4 (`sa live` trust question, replaces #140) building. Plan for the old stack #139-#143: `.shadow/v2-tools/tasks/w371-replan-report.md`.
- **On hold by the owner:** macOS (plan rows 8, 11, 12, the macOS half of 13); S-10 option B. #142 is superseded by `4d84cfc` and waits for the owner to close it.
- **Next:** re-plan T1 then T6 then T5 (serial on `postOffice.ts`), M1b-20b Windows half, M1b-33b CI, M1b-34b release.
- **Orchestrator:** orch-87.
