# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-107, 2026-12-11.

- **Main:** `7317c9e`. orch-107 merged #250 (`/sessions` usage table, SES-7, M4-AC5) and #251 (ACP `list()` tests, partial cache-write sum). M1 code is done; M4 is under way.
- **In review (Codex):** #252 meter and SES-4 handoff in the post office (M4-AC2, review 307), #253 review 306 P2s (308), #254 tree-hold follow-ups (309). No worker runs.
- **Owner decisions:** merges approved standing (2026-12-05), and the classifier allows them again (2026-12-11); always Opus for workers and self-reviews (2026-12-10); Codex reviews again (2026-12-11); git 2.41 minimum; #199 Option A; Gemini read-only by default; S-13 option B; grok: untested, no subscription; whole-file v1 deletions may pass V6.
- **Owner question:** with two held soldiers and no pin, `s` stops neither (#246 PR comment).
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139-#141 and #143 can close.
- **Next:** merge on Codex approval; then the meter and handoff card in the panes (`src/v21/`), CH-9 resume ids; queue in `handoffs/LATEST.md`.
