# Handoff: orch-100 (session `3b098049`) to orch-101 (2026-12-10)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current.

## Owner's instructions in force

- **Claude reviews (the owner, 2026-12-09: Codex is out of usage).** Each review file `C:/Users/johns/codex-reviews/shadow-army/<date>-codex-review-<n>.md` goes to a Claude reviewer tab (`r<n>-review<pr>`, brief like `.shadow/v2-tools/tasks/r479-review225.md`). **Model per RUNBOOK 0.2 *Reviewers*: Opus high for trust, policy, safety, process code; Opus medium otherwise; Sonnet only for small test- or docs-only PRs** (the owner: "yes switch them to opus"). When Codex returns, tell the owner only: "A review is ready for Codex: <path>". Next review file **270**, next session number **484**.
- **Parallel lanes (the owner, 2026-12-09/10):** keep several feature branches that clash with nothing building, and reviewers running beside them, so more PRs are in review at once. Fill a free slot at each tick.
- **Merges:** standing approval for a PR a reviewer approves at its exact head with `Validation:` passing (load-only timeouts the reviewer confirms at the base count as passing); merge bottom-up, retarget children first (V14). Fix small P2 body errors yourself before merging.
- #199 Option A: the JSON soldier policy alone decides; delegates only narrow.
- RAM is tight (3 to 5 GB free of 15.6): one vitest at a time per session, foreground, no full suite; about five sessions at once.
- **A cockpit hook refuses any Bash command containing the words `git worktree remove`** while a worktree holds a `node_modules` link. Reviewer worktrees are left for the owner; write briefs that mention it with the Write tool.

## Main is `c2bfb86` (merged this session: #222, #223, #219, #224)

## PRs and reviews

| PR | Head | Base | State |
|---|---|---|---|
| #225 policy card at start | `e335282` | main | **Claude review 268 approves** (C1 P2 left: the `changes` rows name soldiers by config key, not shown name). Body fixed. **GitHub says CONFLICTING** though `git merge-tree origin/main e335282` is clean (criss-cross merge bases from #222/#224). Merging main into the branch makes an unreviewed head: **ask the owner** before doing it and merging |
| #216 test timeouts | `3aa7f05` | main | w482 fixed review 262's C5 and folded #226 (C6) in; backlog file: 1 run 1/13 fail, 2 reruns 13/13. **Needs round-2 review** (Sonnet medium, test-only) |
| #226 until 12 s on win32 | `85a28cd` | #216's branch | folded into #216 (ancestor of `3aa7f05`); close once it is an ancestor of main |
| #220 grok ACP channel | `7c285c2` | main | w483 fixed review 261's C1 P1 (flags before `agent`), C2 (`--no-leader`), C3 (README). **Needs round-2 review** (Opus high) |

## Running sessions

None. The owner asked orch-100 to start no new sessions and to hand off by prompt (2026-12-10).

## Queue (never two workers on one file)

1. After #225 merges (see its conflict above): M2-AC12 bullet 3, builders in WSP-11's snapshot and read-violation reports (`snapshot.ts`, `postOffice.ts`).
2. After #220 merges: M2-AC15 vendor files stay whole (new test, temp-home hashing per w467's `## Left`); M2-AC1 contract replays wait on the owner's recordings.
3. After #216 merges: check `src/v2/modRelay.test.ts` on main (w473: 2 tests fail with or without its change).
4. Later, from reviews: policy start lines shown in the transcript and `sa live` (267 C1); agy and grok soldiers tested at start (267 C2); "hash changed since last start" line; policy hash of exact text, file vs inline (264 C1, open decision).
5. Owner: S-13 gates the agy adapter (CH-5); grok must be signed in for live grok runs. Close #139-#141, #143; #142 the owner closes. Leftover reviewer worktrees (`r474`, `r475`, `r476`, `r477`, `r478`, `r480`) for the owner to remove.

## Lessons

- A first orch-100 session and its w472 died a minute after launch (login lapse): check `cockpit/task/*.txt` and worktrees for a brief already launched before re-planning.
- When a stacked PR already fixes a review finding on its base, fold it into the base PR instead of reviewing both.
