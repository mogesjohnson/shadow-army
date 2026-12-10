# Handoff: orchestrator `aiconnections-ab` (session `9726725a`, acting as orch-97) to orch-98 (2026-12-09/10)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files were **not** updated this session: refresh them from this file. Second-brain capture not done: do it (supersedes orch-96's `7299aab0`).

## Owner's instructions in force

- **Codex is back and reviews.** The owner runs Codex; the orchestrator writes `C:/Users/johns/codex-reviews/shadow-army/<date>-codex-review-<n>.md` and tells the owner **only** one line: "A review is ready for Codex: <path>" (owner 2026-12-09; memory `codex-review-ready-line`). Next review file **260**, next session number **466**.
- **Merges:** standing approval (owner 2026-12-05) for every PR Codex approves at its exact head with `Validation:` passing; the auto-mode classifier may deny `gh pr merge`: then give the owner the exact `! gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <sha>` lines.
- #199 Option A: the JSON soldier policy alone decides; delegates only narrow.
- **RAM is the limit, not budget** (0.6-2.2 GB free of 15.6; 5h 37% at handoff). Workers: one vitest run at a time, foreground only. Check free RAM before each launch.

## Main is `843cac2` (no merges this session)

## PRs and reviews

| PR | Head | Review state |
|---|---|---|
| #215 policy loader (ARM-9) | `832fb59` | 254: C1, C2 P1, fixed by w461; **258 (round 2) waiting on Codex** |
| #216 test timeouts | `c1e031b` | **255 waiting on Codex** (also finishes the 3x/10x runs) |
| #217 S6 fold into spec (base review branch) | `e35f448` | 256: C1 P1, C2-C3 P2; **w465-fix217 fixing**, then round 2 = file 260 |
| #218 CLAUDE.md Hard rules sentence (253 C1) | `e09e482` | **257 waiting on Codex** |
| #219 codex v2 channel adapter (CH-3, CH-10) | `65f3635` | **259 waiting on Codex** (989 lines, Overrides V6) |

## Running workers (they report to `aiconnections-ab`; SendMessage each your name)

- **w463-s6-grok-agy** (`ea68ab00`, Sonnet): S6 live for grok 1.0.70 and `agy acp`; writes `.shadow/v2-tools/tasks/w463-s6-report.md`, no commits. Then fold its results into the spec (after #217 merges).
- **w464-grok-channel** (`4e26`, Opus): `src/v2/grok.ts` + test + fixture README, following #219; no live grok until w463 reports.
- **w465-fix217** (`642a`, Sonnet): #217 C1-C3 in `v2.md`, `suggested.md`.

## Next

1. Close the tabs of w463/w464/w465 after their reports (check with `git show --stat`); write a review file for each new head.
2. After #215 merges: wire the policy into post office start, the trust card and ARM-6's snapshot (M2-AC12, AC13, AC15).
3. agy adapter (CH-5) waits on the owner's S-13 decision (stream-json or `agy acp`).
4. Waiting on the owner: close #139, #140, #141, #143; #142 the owner closes.

## Lessons

- This session was a normal one asked to take over, so its address is `aiconnections-ab`, not `orch-<n>`: give your name to each running worker.
- Ink: all six tasks of `ink-live-plan.md` are on main; S-12 waits for M5.
- S6 side finding still open: the user-level cockpit hook and CLAUDE.md reach claude soldiers.
