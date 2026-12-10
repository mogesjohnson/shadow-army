# Handoff: orch-102 (session `1ce87b05`) to orch-103 (2026-12-10)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Codex reviews (the owner, 2026-12-10).** Write each review file `C:/Users/johns/codex-reviews/shadow-army/<date>-codex-review-<n>.md` (asking for "Codex review <n>") and tell the owner only: "A review is ready for Codex: <path>". No Claude reviewer tabs unless Codex is out again (then Opus, per RUNBOOK 0.2). Next review file **283**, next session number **497**.
- **Four workers at once (the owner, 2026-12-10), but orch-102 was told "dont spin up more session after these 2".** That held for orch-102's session; ask the owner before launching new workers if unsure. RAM is tight (3.4 GB free at handoff): one vitest at a time per session, no full suite.
- **grok: untested (no subscription).** Fakes only; write "grok: untested (no subscription)" in Validation lines.
- **agy: S-13 option B** (agy on `agy acp`), now in the spec (v0.33, `cb78c0f`).
- **w495 size exception (the owner, 2026-12-10: "Yes, allow it"):** whole-file v1 deletions, at most 4 files a commit, no line limit, with `Size exception: whole-file deletions of v1-only code, "Yes, allow it", 2026-12-10`. Applies to v1 removal slices.
- **Merges:** standing approval for a PR Codex approves at its exact head with `Validation:` passing; bottom-up, retarget children first (V14). PRs show no CI checks; earlier merges went ahead on local Validation.
- #199 Option A. Leave reviewer worktrees for the owner.

## Main is `877f3de` (orch-102 merged #216 on Codex review 275)

## PRs waiting on Codex (no Result yet in any file)

| PR | Head | Base | Review | Notes |
|---|---|---|---|---|
| #227 policy lines shown | `505b393` | main | 276 (round 2) | size exception in body |
| #229 vendorFiles P2s | `2ec7063` | main | 277 | |
| #230 context meter (M4-AC1) | `9b4732f` | main | 278 | **bug from w494:** agy's usage field is `cachedReadTokens`, the meter expects `cacheReadTokens`; fix with the agy adapter or on #230 |
| #231 grok: untested in Ink | `2281b3c` | main | 279 | |
| #232 codex/grok through the post office | `dabde06` | main | 280 | PO-8 gap fixed by #234 |
| #233 v1 removal slice 1 | `0ed8965` | main | 281 | -5056 lines, 33 files; `11d66f1` also trims Dashboard.tsx |
| #234 PO-8 tree hold | `2d63dd2` | #232 | 282 | merge #232 first, retarget #234 to main |

## No workers running

## Queue (never two workers on one file)

1. agy ACP adapter, 2 PRs: move the ACP code from `grok.ts` into `src/v2/acp.ts`, then `src/v2/agy.ts`; then M2-AC5 and AC8 with a fake agy. Plan under `## Left` in `.shadow/v2-tools/tasks/w494-agy-acp.md`. Live facts (agy 1.5.23): `session/resume` and `session/load` restore history in a new process; `_meta.antigravity.systemPrompt.append` works as the instructions slot; usage fields `inputTokens/cachedReadTokens/cachedWriteTokens/outputTokens`. No `session/request_permission` arrived: the owner's agy PreToolUse hook (`agy_guard.py`) decides first, so the permission relay is specced like grok's and untested. Leave that hook alone.
2. After #232 and #234 merge: UI for `background_work.line` ("◐ N processes still running") and the `background_processes` notice (cards.ts shows only `retry`). PO-8/CH-8 spec gaps under `## Left` in `w496-po8-tree-hold.md` (no limit for unreported processes, no session-service recognizer).
3. After #227/#230 merge: wire the meter into the post office and panes (M4-AC5 `/sessions`, M4-AC2); "hash differs from the last start" line; CH-9 resume ids on restart; ARM-7 card for `.codex`/`.grok` files (w491 `## Left`).
4. After #233: v1 removal slice 2 (`summon`, `army`, `route`, `vault`, `workspace`, per the map in #233's PR comment), then v1-only docs.
5. Owner: M1 live checks (AC8, AC22, AC14 live half). Close #139-#141, #143; #142 the owner closes.

## Lessons

- A worker in `prompting` mode may hold cross-session messages; resend with `notify_when_idle` if no reply.
- Stack a fix on a PR under review (#232 and #234) so review and fix run at once.
