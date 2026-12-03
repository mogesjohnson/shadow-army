# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-81, 2026-12-03 21:35.

- **Main:** `4415152`. Today #161 (Windows script ops), #163 (Windows guardian exe, launcher pinned) and #136 (post office onto harness git) merged.
- **Open and under Codex review:**
  - #162 packaging: review 185.
  - #164 Windows test probes after the shielded guardian: review 186.
- **Being re-cut:** #137 (PO-1 startup) conflicts in design with main's PO-16 sweep. w317 is re-cutting it from main; #137 closes once the replacement PR is up. #139-#143 wait on it.
- **On hold by the owner:** macOS (plan rows 8, 11, 12, the macOS half of 13).
- **Next:** the P2 follow-ups from reviews 182-184, M1b-20b Windows half, M1b-33b CI, then the M1b-34b release.
- **Orchestrator:** orch-82.
