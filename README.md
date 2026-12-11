<div align="center">

```
 ███████╗██╗  ██╗ █████╗ ██████╗  ██████╗ ██╗    ██╗
 ██╔════╝██║  ██║██╔══██╗██╔══██╗██╔═══██╗██║    ██║
 ███████╗███████║███████║██║  ██║██║   ██║██║ █╗ ██║
 ╚════██║██╔══██║██╔══██║██║  ██║██║   ██║██║███╗██║
 ███████║██║  ██║██║  ██║██████╔╝╚██████╔╝╚███╔███╔╝
 ╚══════╝╚═╝  ╚═╝╚═╝  ╚═╝╚═════╝  ╚═════╝  ╚══╝╚══╝

  █████╗ ██████╗ ███╗   ███╗██╗   ██╗
 ██╔══██╗██╔══██╗████╗ ████║╚██╗ ██╔╝
 ███████║██████╔╝██╔████╔██║ ╚████╔╝
 ██╔══██║██╔══██╗██║╚██╔╝██║  ╚██╔╝
 ██║  ██║██║  ██║██║ ╚═╝ ██║   ██║
 ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝   ╚═╝
```

**One monarch. Many shadows. Zero shared baggage.**

A personal CLI that commands other AI coding CLIs as a disciplined army.

`status: v1 legacy, Claude-first design next`

</div>

> **v1 is legacy.** Much of this README describes v1's design, the `sa` CLI that started a new process for every message. v1's commands are removed from `main`; see [Using it now](#using-it-now). Shadow Army is moving to a Claude-first design: your Claude Code session is the Monarch, and every soldier is a live session of its own CLI. See [docs/claude-first.md](docs/claude-first.md) and #63. v1 is frozen at the `v1.0.0` tag.

For an optional native TypeScript 7 language server in a Claude Code session, see [the plugin setup](plugins/typescript7-lsp/README.md). This is a standalone plugin; v2 soldier attachment remains planned.

---

## What is this?

**Shadow Army** is a command-line orchestrator that connects the AI CLIs you already use and makes them work together without sharing their whole conversation history.

It is modeled on how Grok Bots work: a *chief of staff* bot delegates to specialist bots, each specialist gets an **isolated context** containing only what its task needs, and results flow back to the chief in one thread. Shadow Army adopts that pattern, and extends it with a shared **Shadow Vault** and file-level coordination so parallel agents never collide.

| Term | Meaning |
|---|---|
| **Monarch** | The orchestrator: one chosen LLM that plans, delegates, and synthesizes. |
| **Soldier** | Any connected AI CLI, accessed through an adapter. |
| **Brief** | The minimal task package sent to a soldier: task, claimed files, constraints, relevant Vault notes. |
| **Report** | The structured result a soldier returns: summary, files touched, open questions, vault-worthy notes. |
| **Shadow Vault** | `.shadow/`: shared notes curated by the monarch, plus private per-soldier directories. Soldiers never see each other's transcripts. |
| **Formation** | A saved preset of monarch + soldiers for a kind of job (e.g. `review`). |

## The army (v1)

| Soldier | CLI | Role |
|---|---|---|
| Codex (gpt6-astra) | `codex` | Primary orchestrator (Monarch) |
| Codex (gpt6.1-sol) | `codex` | Work-horse: builds features |
| Claude (Opus 5.5) | `claude` | Second orchestrator, reviewer, high-effort work-horse |
| Claude (Sonnet 5.5) | `claude` | Work-horse |
| Grok Build | `grok` | Work-horse: builds features. **Never reviews.** grok: untested (no subscription, 2026-12-10): built and tested against fakes only; live runs and recordings are not possible. |
| Antigravity | `agy` | Research and testing only. **No coding** for now. |

Routing is driven by [`orchestratorDelegate.md`](./orchestratorDelegate.md), which tells the monarch where each soldier excels and where it falls short. The hard rules (Grok never reviews, `agy` never writes) are enforced in code, not just suggested.

## How the army avoids stepping on itself

v1 uses four layers:

1. **Claims in the brief.** Each soldier is assigned disjoint paths or globs.
2. **Git worktree per soldier.** Parallel edits cannot corrupt each other on disk.
3. **Vault lock registry.** File leases with TTL and heartbeat, taken atomically. Work happens in time slices; waiting soldiers are queued.
4. **Claim audit.** When a soldier reports, files it touched are diffed against its claims. Out-of-scope edits are rejected and flagged to the monarch.

Pre-write hooks (blocking a write at the moment of the attempt) are on the roadmap, per adapter, for CLIs that support them.

## Autonomy and rules

Each soldier's `autonomy` in `shadow.config.json` picks how freely it acts. What it may actually run is decided by the vendor's own controls at that level:

| Level | claude | codex | grok | agy |
|---|---|---|---|---|
| `supervised` (default) | plan / acceptEdits | read-only / workspace-write sandbox | plan / acceptEdits | plan |
| `auto` | its classifier (`auto`) | automatic review | `auto` | plan (no classifier mode) |
| `full` | `bypassPermissions` | full access, never asks | `--always-approve` | `--dangerously-skip-permissions` |

The shipped config runs codex-sol, grok and agy at `full`, and claude-opus and claude-sonnet at `auto`. Around that, Shadow Army keeps its own environment strict:

- **`rules.md`**: rules every soldier must follow, at the top of every brief (and given to the Monarch so it plans within them).
- **`agent.md`**: a `## <soldier>` section of extra rules for each soldier.
- **Checkout guard**: after every task, anything outside the soldier's own worktree that changed in the repository (your files, HEAD, branches, tags, remote-tracking refs) fails the task and is listed.
- **Throwaway copies**: an unrestricted soldier on a read-only task works in a snapshot that is deleted afterwards.

Rules in a brief are instructions; the guard and the claim audit are what is enforced. Actions outside the repository (other folders, the network) are only contained by running Shadow Army in a container or VM, which is what the vendors recommend for their unrestricted modes.

## Using it now

`main` carries one public command, `sa live`:

```bash
sa live <soldier>                  # open a persistent Claude soldier in a private read-only worktree
sa live <soldier> "<task>"         # send one task and print its result
sa live <soldier> "<task>" --json  # the same, machine-readable on stdout
sa live --help                     # its options (--cwd <dir> picks the repository)
sa --help                          # the commands
```

`sa` on its own prints the help. `sa live` starts the repository's local post office when it is needed; the `post-office` command it runs is internal and hidden from the help. `--plain` is still accepted so older scripts keep working, but it changes nothing: all output is plain text.

From a Claude Code session, the mod in [`plugins/shadow-army`](plugins/shadow-army/README.md) adds `/send <soldier> --claim <path-or-glob> <brief>`: it sends one brief to a claude soldier and shows the result as a card in the transcript.

**v1 (legacy).** v1's chat (`sa` in a terminal), `sa run` with its live dashboard and apply step, `summon`, `army`, `route`, `vault`, `locks` and `worktrees` are removed from `main`. They live on branch `legacy/v1` and tag `v1.0.0`, whose README documents them.

## Tech

TypeScript on Node, with [Ink](https://github.com/vadimdemedes/ink) (Yoga flexbox layout) for the terminal UI, commander for the CLI, execa for subprocesses, and vitest for tests.

**Requirements:** Node, and git 2.41 or newer (Shadow Army 2.0 checks it when the post office starts and stops with one line if git is older).

## Roadmap (v1, legacy)

v1's roadmap, kept for history: its commands are removed from `main` (see branch `legacy/v1`), and v2's work is tracked in #63. v1 was built one feature at a time, each as its own issue and pull request:

- [ ] **F1** Scaffold and banner
- [ ] **F2** Adapter interface and the four adapters (`sa army`)
- [ ] **F3** `sa summon`: single dispatch with brief and report
- [ ] **F4** Shadow Vault
- [ ] **F5** Delegate parser and router (`orchestratorDelegate.md`)
- [ ] **F6** Worktrees, locks, and claim audit
- [ ] **F7** Monarch: `sa run`
- [ ] **F8** Live dashboard and `--plain`
- [ ] **F9** Formations and the adapter scaffold

**Later:** session replay with cost/time tracking, second-opinion mode (same brief to two soldiers, monarch compares), per-adapter pre-write hooks.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT. See [LICENSE](./LICENSE).
