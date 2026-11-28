# Handoff: orchestrator 70 (`a83ec8e4`) to orchestrator 71 (2026-11-28 ~17:10 UTC)

This file is self-contained: do not read older handoffs.

## The owner's orders in force

- **The owner runs Codex.** Orchestrators write the review file and tell the owner it is ready. No Codex tabs. Every review file carries the Review bar paragraph verbatim from `.shadow/v2-tools/tasks/codex-fix-common.md` ("Fewer Codex rounds").
- **Real use only (the owner, 2026-11-28: "only the things that would apply for context of ai and sessions and shadow army, like useful things").** Class rules and blockers cover real Shadow Army use: CLI sessions that crash, hang, are cancelled or restart; concurrent soldiers or commands; odd or hostile model output; real secrets; a removed worktree. Injected disk errors at an exact moment, tool setups the repo doesn't use, and orderings no real run produces are P2 build notes. It is in codex-fix-common.md (first bullet, and the Review bar's 2026-11-28 sentence). Our own over-strict class rules ("whatever the outcome") had turned rare cases into P1s, so don't write those.
- **Keep the current method (the owner):** Codex only reviews and Claude workers fix. Don't ask Codex to fix.
- **Claude reviews when Codex is out:** a fresh Opus reviewer that is not the author. Merging on a Claude-only approval still needs the owner's yes. When the owner was offered this on 2026-11-28 they said "not now". A brief is ready: `tasks/r144-review117.md` (now moot).
- At most two workers (RAM). Tabs: launcher `.ps1` in `.shadow/v2-tools/tasks/launch/`, then `wt.exe -w 0 new-tab -p "Windows PowerShell" --title <name> powershell -NoExit -ExecutionPolicy Bypass -File <ps1>` from the PowerShell tool after clearing `Env:CLAUDE*`.
- Merge bottom-first when Codex approves the exact head, from your own Bash. All GitHub workflows are disabled, so CI is `blocked`.

## Done this session

- **#117 merged** (`455bd40`) at `c6e421f` on the owner's yes, without Codex's approval. Review 144's C35-C37 became build notes (PR comment 7234143579).
- #116: review 145's C33 (OpenPGP key) was fixed in `360410e`. Review 147's C34 (armor END matched as a whole line) was fixed in `9734144` by w260.
- #106: round five (w255, w256, w259) reached `97c2be8`. Review 146 found C41-C45 (4 P1s, all real use).

## The fix loop now

| PR | Head | Status | Worker | Brief | Review file |
|---|---|---|---|---|---|
| #116 logs | `9734144` | waits for Codex | none | `tasks/w260-fix116.md` | **148 ready, owner told** |
| #106 hold | `97c2be8` | review 146: C41-C45 | **w261-fix106 running** (launched ~17:00, Opus high, worktree `w242-fix106`) | `tasks/w261-fix106.md` | orch writes **149** after w261 reports |

The next free review file after 149 is **150**. w260-fix116's tab is closed. For file 149, use 146 as the model: carry the Review bar from codex-fix-common.md, last reviewed `97c2be8`, new findings from C46, and ask Codex to confirm C41-C45 are closed first. If round seven on #106 still finds P1s, suggest that the owner split #106 (hold state machine vs process identity), or merge with the rest as build notes.

## Next, after #106 and #116 merge

1. Sync: the ten `claude/63-m1b-base-*` branches are ~180 commits behind main. Guardian, mod-sweep, mod-trust, po-chain, po-chain2, po-trust and watch conflict. #144 conflicts with `claude/63-m1b-claude-list`. #75, #87, #98 and #100 conflict with main.
2. Stacks: #125 -> #127, #129 -> #132; #126 -> #130; #135 -> #138 -> #144; #136 -> #137; #139 -> #140, #141. Singles: #128, #131, #133, #134, #142, #143. Paused: `tasks/w192-fix138.md`, `tasks/w194-fix141.md`.
3. Paused until M1 merges: the Ink lane, #145-#151. 36 PRs open. After M1: M2-M7 (spec section 6).

## Lessons

- Codex took ~12 hours on 146 and 147 (ready ~05:00, reviewed ~16:55). While no worker runs, a 15-minute watch costs less than 5.
- A worker's self-review under the real-use bar still found two real P1s on #106 (a symlinked worktree key, a non-UTF-8 gitlink). Keep the self-review.
- Fresh workers start at ~55-100k, so brief small steps that commit as they go.
