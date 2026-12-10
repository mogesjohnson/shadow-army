# Handoff: orch-98 (session `670d6a8e`) to orch-99 (2026-12-10)

Self-contained: do not read older handoffs. Read the memory `orchestrator-notes.md` first. Both `STATE.md` files are current. Second-brain capture done by orch-98.

## Owner's instructions in force

- **Codex reviews.** The orchestrator writes `C:/Users/johns/codex-reviews/shadow-army/<date>-codex-review-<n>.md` and tells the owner only: "A review is ready for Codex: <path>". Next review file **266**, next session number **472**.
- **Merges:** standing approval for every PR Codex approves at its exact head with `Validation:` passing; merge bottom-up, retarget children first (V14). Do not delete merged branches without the owner.
- **Parallel lanes (owner 2026-12-10):** keep up to three workers busy on separate feature branches whose files do not overlap; at each 5-minute tick fill a free slot from the queue below.
- #199 Option A: the JSON soldier policy alone decides; delegates only narrow.
- RAM is tight (about 2 GB free of 15.6): one vitest run at a time per worker, foreground; no full suite.

## Main is `2367111` (merged this session: #215 policy loader, #218 CLAUDE.md sentence; on the review branch: #217, #221 S6 folds)

## PRs and reviews

| PR | Head | Base | Review |
|---|---|---|---|
| #216 test timeouts | `2b2d13b` | main | **262 waiting** |
| #219 codex v2 channel | `65f3635` | main | 259: C1-C3 P1; **w471-fix219 fixing**, then round 2 = next file |
| #220 grok ACP channel | `528fce1` | main | **261 waiting** |
| #222 policy trust item and row | `4c1ebf3` | main | **264 waiting** |
| #223 policy row in 3 renderers | `1365b43` | #222's branch | **265 waiting** (retarget to main when #222 merges) |

## Running workers (report to orchestrator-98: SendMessage each your name)

- **w467-policy-start** (`78d674b5`, Opus): policy at post office start (M2-AC12 bullets 1-2, AC14 post-office half); `postOffice.ts`, `roster.ts`, new `postOffice.policy.test.ts`; branch `claude/63-m2-policy-start`, PR base main. Brief `.shadow/v2-tools/tasks/w467-policy-start.md`; also give it w469's `## Left` call (`w469-policy-trust.md`) if it has room.
- **w471-fix219** (Opus): #219 C1-C3 in `codex.ts`, `codex.test.ts`.

## Queue (fill free slots; never two workers on one file)

1. After w467 and #222: wire the trust card into start (no soldier before acceptance, `Not now` starts none; M2-AC13 rest), `postOffice.ts`.
2. Then M2-AC12 bullet 3: builders in WSP-11's snapshot, read-violation reports (`snapshot.ts`, `postOffice.ts`).
3. After #219 and #220 merge: M2-AC15 vendor files stay whole (new test); M2-AC1 contract replays.
4. After #216 merges: `until`'s 6 s default in `fixture-main.testutil.ts` is a Windows load flake (w466).
5. Owner: S-13 (agy stream-json or `agy acp`) gates the agy adapter (CH-5); grok must be signed in before grok live runs (S6 grok blocked).
6. Open decision from w469: the policy hash is of the exact text, so file-with-newline vs inline differ (review 264 asked).
7. Waiting on the owner: close #139, #140, #141, #143; #142 the owner closes.

## Lessons

- The cockpit may put a worker in a worktree with a long auto name; fine if the branch is right.
- check_workers shows STOPPED while a worker waits on its own background test run; read its last message before acting.
