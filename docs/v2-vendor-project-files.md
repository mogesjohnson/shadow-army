# Vendor CLIs and the project files they read

Why this exists: Codex review 280 C4 (PR #232) found that a soldier opened on a repository with `.codex` or `.grok` files gets no trust-card row for them. This page records what each CLI does with project files. It makes no recommendation about the card. It only says what is uncovered (#63, ARM-7).

ARM-7's card covers `shadow.config.json`, `orchestratorDelegate.md`, `rules.md`, `agent.md` and `.mcp.json` (`POLICY_FILES` in `src/v2/trust.ts`). Nothing else is on it.

Sources were read on 2026-12-10. The vendor docs are not versioned, so each claim is current as of that date and not tied to a CLI version unless said. No vendor CLI was started to check a claim. `not confirmed` means the docs and source did not settle it. Our flags and environment are read from `src/v2/*.ts` and are not changed here.

## claude

Our launch (`claudeChannelArgs` in `src/v2/claude.ts`): `-p --input-format stream-json --output-format stream-json`, `--permission-mode <by autonomy>`, `--permission-prompt-tool stdio`, `--settings <auto memory off>`, `--append-system-prompt[-file]`. The environment sets `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and drops `SHADOW_POLICY`. We pass no `--setting-sources`, `--bare`, `--mcp-config` or `--add-dir`.

What it reads on its own:
- Instructions: `CLAUDE.md` and `CLAUDE.local.md` in the working folder and every folder above it (not the filesystem root). `.claude/CLAUDE.md` and `.claude/rules/`. `AGENTS.md` only when no `CLAUDE.md` or `CLAUDE.local.md` exists at or above the folder (v2.1.277 or later). Files in subfolders load when Claude reads a file there. [memory](https://code.claude.com/docs/en/memory.md)
- Settings: `.claude/settings.json` and `.claude/settings.local.json` in the project, plus user and managed settings. Our `--settings` outranks them for auto memory only. [settings](https://code.claude.com/docs/en/settings.md)
- Hooks: in those settings files, and in project skills and subagents. [hooks](https://code.claude.com/docs/en/hooks.md)
- MCP servers: `.mcp.json` at the project root. [mcp](https://code.claude.com/docs/en/mcp.md)
- Skills, commands, subagents: `.claude/skills/`, `.claude/commands/`, `.claude/agents/`. [skills](https://code.claude.com/docs/en/skills.md), [sub-agents](https://code.claude.com/docs/en/sub-agents.md)

Trust: the interactive trust dialog never shows under `-p`. The docs treat the folder as trusted for hooks, so hooks in `.claude/settings.json` run in a folder never trusted. The same holds for the project's `env` block, helper commands such as `apiKeyHelper`, and servers in `.mcp.json`, which connect without asking. `permissions.allow` rules and `additionalDirectories` from the project file are not used until the folder is trusted. Frontmatter hooks in project subagents, project plugins and inline subagent MCP servers are not used. [permissions: what runs before you trust a folder](https://code.claude.com/docs/en/permissions.md#what-runs-before-you-trust-a-folder), [hooks: workspace trust](https://code.claude.com/docs/en/hooks.md#workspace-trust)

Can run code or widen access: hooks, the `env` block and helper commands in `.claude/settings.json`; `.mcp.json` servers (their `headersHelper` is not run under `-p`); project skills with `allowed-tools`. `permissions.defaultMode` values `auto` and `bypassPermissions` do not take effect from project or local settings. [settings](https://code.claude.com/docs/en/settings.md)

Not confirmed: whether `--permission-prompt-tool stdio` changes any of the `-p` rows above.

## codex

Our launch (`src/v2/codex.ts`): `codex app-server` over stdio, working folder as `cwd`. Each `thread/start` or `thread/resume` passes `cwd`, `model`, `sandbox`, `approvalPolicy`, `approvalsReviewer` and `developerInstructions`. We pass no `-c` overrides and no `--dangerously-bypass-hook-trust`. We do not set `CODEX_HOME`. Adapter fixtures were read from 0.172.0.

What it reads on its own:
- Instructions: `AGENTS.override.md`, then `AGENTS.md`, then names in `project_doc_fallback_filenames`, one file per folder, from the project root (usually the git root) down to the working folder. 32 KiB total by default. [AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md)
- Settings: `.codex/config.toml` from the project root down to the working folder, closest wins. A project marked untrusted skips all project `.codex/` layers (config, hooks, rules). [config basics](https://developers.openai.com/codex/config-basic)
- Hooks: `.codex/hooks.json` in trusted projects. In a linked git worktree a project layer can read hooks from the matching folder of the main checkout. [hooks](https://developers.openai.com/codex/hooks)
- MCP servers: `[mcp_servers]` in `.codex/config.toml`, trusted projects only. [mcp](https://developers.openai.com/codex/mcp)
- Skills: `.agents/skills` in every folder from the working folder up to the repo root. [skills](https://developers.openai.com/codex/skills)

Trust: the trust level is kept per project path in the user's own `~/.codex/config.toml` (`projects` table); the lookup code is `codex-rs/config/src/project_trust.rs` ([rust-v0.172.0](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/config/src/project_trust.rs)). Non-managed hooks must also be reviewed and trusted by hash before they run; changed hooks are skipped until trusted. User and system hooks, rules and config load in untrusted projects. Our flags do not change any of this.

Can run code or widen access: hooks; MCP servers; `.codex/config.toml` keys for sandbox and approvals. Our `thread/start` passes the sandbox and approval policy for the autonomy level. Whether a project `.codex/config.toml` can override those thread parameters is not confirmed.

Not confirmed: whether the app-server asks the owner to trust a new folder (its output goes to a host that may not show it), and what it does with an unknown folder when no prompt is possible.

## grok

Untested here: there is no grok subscription, so every claim below comes from xAI's docs and none was seen running. The adapter's fixtures are from 1.0.70 (`GROK_FIXTURE_VERSION`); the docs carry no version.

Our launch (`src/v2/grok.ts`): `grok <--permission-mode plan|auto | --always-approve> agent --no-leader stdio`. `session/new` passes `cwd`, `mcpServers: []` and `_meta.rules`. No `--trust`, no `--sandbox`, no `GROK_HOME`. The flags are placed so `~/.grok/config.toml`'s `permission_mode` never applies.

What it reads on its own:
- Instructions: from the repo root down to the working folder, in each folder any of `AGENTS.md`, `Agents.md`, `AGENT.md`, `CLAUDE.md`, `Claude.md`, `CLAUDE.local.md`, and every `*.md` in `.grok/rules/`. Plain `*.md` in `.claude/rules/` and `.cursor/rules/`. Gitignored files are skipped. No size cap. [project rules](https://docs.x.ai/build/features/project-rules.md)
- Settings: project `.grok/config.toml` contributes only `[mcp_servers]`, `[plugins]` and `[permission]`. `.grok/sandbox.toml` defines custom sandbox profiles. [settings reference](https://docs.x.ai/build/settings/reference.md)
- Hooks: `.grok/hooks/*.json`. Hook files from `.claude/settings.json` and `.cursor/hooks.json` are read as well. [hooks](https://docs.x.ai/build/features/hooks.md)
- Skills: `.grok/skills/`, walked up to the repo root. [skills](https://docs.x.ai/build/features/skills-plugins-marketplaces.md)

Trust: project hooks need trust: granted once with `/hooks-trust` or `--trust`, stored in `~/.grok/trusted_folders.toml`, and the same decision covers project MCP and LSP servers. Not confirmed: whether `grok agent stdio` (ACP) ever shows that prompt, and whether `--trust` or a stored decision is applied there. Whether the client's `mcpServers: []` stops project `[mcp_servers]` from loading is not confirmed.

Can run code or widen access: hooks (including Claude-format ones); `[mcp_servers]`; `[permission]` allow rules; a `.grok/sandbox.toml` profile (only if a profile is selected, which is user config).

## agy

No adapter on `main`. The post office refuses agy under S-13. Nothing about agy's project files was researched: `not confirmed` throughout.

## Summary

Files in the working folder and above. "Card" is ARM-7's card today.

| File | CLI | Can run code or widen access | Card |
| --- | --- | --- | --- |
| `.mcp.json` | claude | yes: servers connect under `-p` without asking | yes |
| `.claude/settings.json`, `.claude/settings.local.json` | claude | yes: hooks, `env`, helper commands run under `-p` | no |
| `.claude/skills/`, `.claude/commands/`, `.claude/agents/` | claude | yes: skills and subagents can carry hooks and tool grants (subagent hooks not used under `-p`) | no |
| `CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/`, `AGENTS.md` | claude, grok (AGENTS.md also codex) | no, instructions only | no |
| `.codex/config.toml` | codex | yes: MCP servers, sandbox and approval keys (trusted projects only) | no |
| `.codex/hooks.json` | codex | yes (trusted projects, hash-reviewed) | no |
| `.agents/skills/` | codex | not confirmed | no |
| `AGENTS.md`, `AGENTS.override.md` | codex | no, instructions only | no |
| `.grok/config.toml` | grok | yes: `[mcp_servers]`, `[permission]` | no |
| `.grok/hooks/*.json` | grok | yes (needs grok trust) | no |
| `.grok/sandbox.toml`, `.grok/skills/`, `.grok/rules/` | grok | sandbox profile and skills: not confirmed; rules: no | no |
| agy files | agy | not confirmed | no |
| `shadow.config.json`, `orchestratorDelegate.md`, `rules.md`, `agent.md` | Shadow Army | routing and autonomy | yes |
