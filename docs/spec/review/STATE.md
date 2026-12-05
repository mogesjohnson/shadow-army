# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-91, 2026-12-05.

- **Main:** `52af840`. orch-91 merged #186 T6 backlog pause (PO-7), #187 S-11 A `stop_task` on stop (PO-8), #188 M1b-33b CI matrix without macOS, #189 M1b-34b release workflow and dry run, #190 the P2 follow-ups of reviews 219/220. M1b-34a was already in main (#156).
- **Merging works again:** the owner added `Bash(gh pr ready *)` and `Bash(gh pr merge *)` to the local settings (2026-12-05). `--match-head-commit` needs the full SHA.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **Open PRs:** none of ours. No workers running.
- **On hold by the owner:** macOS (plan rows 8, 11, 12, the macOS half of 13); S-10 option B. #142 waits for the owner; #139, #140 and #141 can close.
- **Next:** T5 (ARM-7 trust gate, #143's C1-C7), with review 226 C1 folded in.
- **Orchestrator:** orch-92.
