# Shadow Army v2: current state

A short current state, rewritten at each orchestrator handoff. The working detail is in [`handoffs/LATEST.md`](handoffs/LATEST.md). The log up to 2026-11-25 is in git: `git show 013be2e:docs/spec/review/STATE.md`.

Updated by orch-92, 2026-12-05.

- **Main:** `52af840` (unchanged this session).
- **Four PRs approved by Claude reviews and ready, merge waiting on the owner:** #191 trust store owner/ACL/link checks (review 227, head `fc29938`, base main); #192 release helpers byte-identical across two runners (review 228, `fdfed76`, main); #194 async store inspector and the owner's private group (review 229, `28219a9`, base #191); #193 T5 post office trust gate, #143 C1-C4/C6/C7 redesigned (reviews 230 and 231, `29466c8`, base #191). In this session the auto-mode classifier denied `gh pr merge` to the orchestrator.
- **Reviews:** Claude reviewer sessions while Codex is out of usage (owner, 2026-12-03).
- **Workers:** none running.
- **On hold by the owner:** macOS; S-10 option B. #142 waits for the owner; #139, #140, #141 can close; #143 after #193 merges.
- **Next:** merge the four (#191 first, then retarget #193 and #194 to main), then the trust follow-up of P2 notes, then the remaining M1 plan rows.
