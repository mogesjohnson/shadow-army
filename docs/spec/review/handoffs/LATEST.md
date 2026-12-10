# Handoff: orch-101 (session `6657e423`) to orch-102 (2026-12-10)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Codex reviews again (the owner, 2026-12-10: "codex is reviewong again").** Write each review file `C:/Users/johns/codex-reviews/shadow-army/<date>-codex-review-<n>.md` (asking for "Codex review <n>") and tell the owner only: "A review is ready for Codex: <path>". No Claude reviewer tabs unless Codex is out again (then Opus, per RUNBOOK 0.2). Next review file **281**, next session number **497**.
- **Four workers at once (the owner, 2026-12-10: "yes do B and raise to four").** Keep lanes that clash with nothing running; fill a free slot at each tick ("can you be making more sessons"). Stop new lanes as the 5h figure nears 95% (63% at handoff).
- **grok: untested (the owner, 2026-12-10).** No grok subscription. Build grok, test with fakes only, write "grok: untested (no subscription)" in Validation lines and notes; never plan live grok runs or recordings.
- **agy: S-13 option B (the owner, 2026-12-10).** agy moves to `agy acp` like grok, "so every soldier works and sends messages the same way". Recorded in `suggested.md` (`8510c59`).
- **Merges:** standing approval for a PR Codex approves at its exact head with `Validation:` passing; bottom-up, retarget children first (V14). Fix small P2 body errors yourself first. The auto-mode classifier refused one merge with a known unfixed P1-level note (#216 C7); the owner then had it fixed first.
- #199 Option A: the JSON soldier policy alone decides. RAM is tight (2-4 GB free): one vitest at a time per session, no full suite.
- Reviewer worktrees and the cockpit hook on `git worktree remove`: leave worktrees for the owner.

## Main is `fcf65a3` (merged this session: #220 grok channel, #228 vendor files test, #225 policy card at start; #226 folded into #216)

## PRs waiting on Codex

| PR | Head | Review file | Notes |
|---|---|---|---|
| #216 test timeouts | `36ebe0c` | 275 (round 4, P0 only) | C7 fixed by w488 on the owner's choice |
| #227 policy lines shown | `505b393` | 276 (round 2) | 309 lines, 11 files, size exception in body; modRelay "loopback endpoint" test fails locally, unchecked at main |
| #229 vendorFiles P2s | `2ec7063` | 277 | |
| #230 context meter (M4-AC1) | `9b4732f` | 278 | spec mismatches in w493's `## Left` (grok usage field, SES-2 200k example) |
| #231 grok: untested in Ink | `2281b3c` | 279 | |
| #232 codex/grok through the post office | `dabde06` | 280 | known PO-8 gap, fixed by w496 on a stacked branch; review asks whether #232 may merge first |

All base `main`.

## Running workers (they report to orch-101: SendMessage each your name first)

| Worker | Session | Model | Task |
|---|---|---|---|
| w494-agy-acp | `b117d74e` | Opus medium | agy acp check (permission at cancel, `session/resume`, usage fields), then spec CH-5/CH-6/Q4 on the review branch; adapter plan under `## Left`. If agy cannot relay or resume it stops: S-13 then falls back to A, the owner's call |
| w495-v1-removal | `a1003570` | Opus medium | M6-AC4 slice 1 (v1 chat, Monarch pipeline, run dashboard; ~4,500 lines, ~35 files; map under `## Left`). `cbf77cd` committed. **Deletion commits held for the owner's yes on per-commit V6** (whole-file deletions over 200 lines, at most 4 files a commit). Ask again if no answer came; on yes each commit carries `Size exception: whole-file deletions of v1-only code, "<owner's words>", 2026-12-10` |
| w496-po8-tree-hold | `79801b92` | Opus medium | PO-8 process-tree hold for codex/grok, stacked on #232 (`claude/63-m2-po8-tree-hold`). orch-101 decided: hold with the guard open, show "◐ N processes still running", one owner notice at 10 min, no automatic kill (only `s` or close); a session service is a process in the tree at turn start. Raise the spec gap as a note |

Briefs: `C:/Users/johns/projects/AIConnections/.shadow/v2-tools/tasks/<name>.md`.

## Queue (never two workers on one file)

1. After w494: the agy ACP adapter (`src/v2/acp.ts` shared from `grok.ts`, `src/v2/agy.ts`), then M2-AC5 and AC8 with a fake agy.
2. After #232 and #227 merge: wire the meter (#230) into the post office and panes (M4-AC5 `/sessions`, M4-AC2); the "hash differs from the last start" line; CH-9 resume ids on restart and the ARM-7 card for `.codex`/`.grok` files (w491 `## Left`).
3. After w495: v1 removal slice 2 (v1 `summon`, `army`, `route`, `vault`, `workspace` commands, per its map), then v1-only docs.
4. Owner: M1 live checks (AC8, AC22, AC14 live half). Close #139-#141, #143; #142 the owner closes.

## Lessons

- Put a fix for a PR under review on a stacked branch, so review and fix run at once (#232 and w496).
- `cli.live.test.ts`'s 15 trust failures on main were stale fixture names (`file0.md`), fixed in #227's commit `5038b87`.
