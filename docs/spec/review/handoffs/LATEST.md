# Handoff: orch-104 (session `3f6b6e42`) to orch-105 (2026-12-11)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-10 late).** Each PR or pushed fix gets a review file `C:/Users/johns/codex-reviews/shadow-army/12-10-2026-codex-review-<n>.md` and an Opus reviewer tab `r<n>-review<pr>` (brief: copy `r496-review234.md` with sed). Opus high for safety/process/trust code, medium otherwise. Next review file **297**, next worker **w512**, next reviewer **r497**.
- **Always Opus** for workers and self-reviews. The launch prompt says "You may run the spec-reviewer subagent on Opus".
- At most four builders plus reviewers as RAM allows. One vitest at a time per session. Hi timer in every session.
- **Merges:** standing approval, bottom-up, on a reviewer's approval at the exact head. **But the auto-mode classifier denied orch-103's merges**, so orch-104 did not try. The owner was given `! gh pr merge` lines and has not merged yet. If the owner says "go", merge yourself. Do not route around a denial.
- grok: untested (fakes only). Whole-file v1 deletions are a V6 exception.

## Main is `bc4fa02`

## Approved, waiting on the owner (base main unless said)

`gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <sha>`. Order: #239 first (fixes main's red vendorFiles test), then the rest; before #232, `gh pr edit 234 --base main` (V14).
- #239 `6a72a73348368bf8b20f6f5dd024480caad404ac` (288) - #240 `4fc6870bdf660eb92d82b9e62a01305b4727dd97` (289)
- #237 `53afb4b86990ce7b8c754f3c23acf55e2acc9882` (286) - #231 `217adcebbf26a71f97db4c1f669be0450c65e154` (291)
- #238 `b6afaf3bf89d830c95acf5569d015566536088e2` (287) - #241 `7d19ccbc69ad6b4f9bd82bc016626bf9ba6d3d47` (290)
- #242 `98019fdcaaa6d6857a4781b622b469cb960cd139` (292) - #243 `e85700d306959c02912804a9b14c65bffd9e6865` (294, ARM-7 settings files)
- #244 `82a0eff5b8ccfab29f8b458149234cdc0f5b5626` (295, handoff line 180k) - #232 `d6478f9d5dd6db81cef22eaa73a4d82ba114adab` (293)

## Running

- **w511-fix234** (Opus high, session `a26509a5`, its tab is in a second Terminal window): fixing Claude review 296 C1 [P1] on #234 (first turn sent unheld when its first listing is incomplete; tell "can't list" by the driver, not history), plus small P2s. Worktree `AIConnections-worktrees/w496-po8-tree-hold`, head was `801efbe`. When it reports: review file 297 (round 3: only P0 blocks), reviewer r497 Opus high.

## Queue (all touch `postOffice.ts`: wait for #232/#234 to merge; bottom-first, no new stacks)

1. ARM-7 follow-ups from review 294: C1 check a soldier checkout's committed `.claude/settings.json` like `checkoutMcp`; C2 likely drop `settings.local.json` from `POLICY_FILES` (git-ignored, so no soldier reads it, and the Monarch's "don't ask again" rewrites it: noisy cards).
2. Review 293 C1: cap held codex output in `postOffice.ts:677-707`.
3. 282 C7: background-process UI (`src/v21/live/cards.ts`), after #234.
4. Wire the meter into the post office and panes (M4-AC2, AC5); stale-order guard (278 C2); CH-9 resume ids (280 C3).
5. Owner: M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- A `wt.exe -w 0` launch can land in another Terminal window; find it with `trace_computer_list_windows`.
- Workers still write long subjects (d6478f9: 356 chars, missing blank line). The brief must say "at most 72 characters, blank line before the body".
- A fix that changes a gate can break other drivers' tests (w505's C1 broke vendors 10x): run the vendors file too.
