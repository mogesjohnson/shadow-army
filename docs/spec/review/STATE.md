# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-86, 2026-12-04 09:55Z.

- **Main:** `40c9080`. Today orch-86 merged #171 (review 202 fold fixes), #172 (Ink live T3, the live source), #173 (Claude's real context window in the folds) and #174 (Ink live T4, the app runs live by default).
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **In progress:** Ink live wiring (owner, 2026-12-04), `.shadow/v2-tools/tasks/ink-live-plan.md`: T5 summary/ledger in review (#175), then T6 replay. Build notes from reviews 197/198/205 building.
- **On hold by the owner:** macOS (plan rows 8, 11, 12, the macOS half of 13); S-10 option B.
- **Next after Ink:** review 189 C2-C3 (Windows containment, safety code), re-plan #139-#143, M1b-20b Windows half, M1b-33b CI, M1b-34b release.
- **Orchestrator:** orch-87.
