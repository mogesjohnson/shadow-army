# Handoff: orch-103 (session `77fba1a5`, listed as `orch-102`) to orch-104 (2026-12-11)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Claude reviews (owner, 2026-12-10 late: "codex is done revieign, claude will review again").** For each PR, write a review file `C:/Users/johns/codex-reviews/shadow-army/12-10-2026-codex-review-<n>.md`. Add a reviewer brief `.shadow/v2-tools/tasks/r<n>-review<pr>.md` (copy `r492-review242.md`) and launch it as an Opus tab: high for safety code, medium otherwise. Next review file **293**, next worker **w509**, next reviewer **r493**.
- **Always Opus (owner, 2026-12-10: "actaully always use opus").** This covers every worker and every self-review (memory `worker-model-by-risk`). The launch prompt must say "You may run the spec-reviewer subagent on Opus". A peer message alone does not authorize a subagent.
- **"spin up as many sessions tha ram can allow"**: at most four builders, plus reviewers as RAM allows (2-3 GB free). One vitest at a time per session.
- **Keep the API warm:** run the hi timer in every session (`sleep 3000`, then say hi and restart).
- **Merges:** the standing approval covers merging, bottom-up, on a reviewer's approval at the exact head. **But the auto-mode classifier denied orch-103's merges of #239/#240/#237**, probably because review 289 said "merge after the owner's acceptance". The owner was given the `! gh pr merge` lines below. Check what the owner has already merged. If the owner says go, merge yourself. Do not route around a denial.
- grok: untested (no subscription). agy on `agy acp` (S-13 B). Whole-file v1 deletions are a V6 exception.

## Main is `bc4fa02` (orch-103 merged #229, #230, #233, #235, #227, #236)

## Approved, waiting to merge (exact heads; all base main, clean)

`! gh pr ready <n> && gh pr merge <n> --merge --match-head-commit <sha>`:
- #239 `6a72a73348368bf8b20f6f5dd024480caad404ac`: fixes main's red claude vendorFiles test (review 288)
- #240 `4fc6870bdf660eb92d82b9e62a01305b4727dd97`: vendor project-file doc (289). Its finding: `claude -p` runs `.claude/settings.json` hooks with no trust row. Note for ARM-7: that file is the first candidate for a card row.
- #237 `53afb4b86990ce7b8c754f3c23acf55e2acc9882`: agy ACP adapter (286)
- #231 `217adcebbf26a71f97db4c1f669be0450c65e154`: the "grok: untested" label (291)
- #238 `b6afaf3bf89d830c95acf5569d015566536088e2`: meter follow-ups (287)
- #241 `7d19ccbc69ad6b4f9bd82bc016626bf9ba6d3d47`: v1 docs and help (290)

## Running

- **w508-finish232** (Opus high, session `d310f616`): finishing #232 (Codex 280 C2 redaction, C5) in `AIConnections-worktrees/w491-vendor-soldiers-...`. w501 stalled there because its inbox dropped messages. When w508 reports, write the review file and launch an Opus-high reviewer.
- **r492-review242** (`f0c1723b`): #242, the findRepo junction fix (review 292). r490 and r491 are done; close their tabs.

## Queue (never two workers on one file)

1. After w508 pushes: **w505-fix234** (brief ready, Opus high), for Codex 282 C1-C6 on #234. Merge #232 into it first. Merge order (Codex): retarget #234 to main, merge #232, then #234.
2. After #234: the background-process UI (282 C7: the `background_work` line and the stop hint in `src/v21/live/cards.ts`).
3. Wire the meter into the post office and panes (M4-AC2, AC5). `src/v2/instructions.ts:40` says 200k where the line is 180k. Add a stale-order guard (278 C2). Pass CH-9 resume ids (280 C3).
4. ARM-7: a card row for `.claude/settings.json` (the #240 finding).
5. Owner: M1 live checks (AC8, AC22, AC14 live half). Close #139-#141 and #143; the owner closes #142.

## Lessons

- If a worker's inbox drops messages and it stalls, close it and launch a fresh worker on the same worktree.
- Workers keep writing commit subjects over 72 characters. Remind them in the brief.
- Check a "fails on main too" claim against when the worker's base was cut (#225 broke the vendorFiles test).
