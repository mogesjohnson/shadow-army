import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync as exists, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRoster } from "../core/roster.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { ChannelEvent, ChannelOptions } from "./channel.js";
import { ClaudeChannel } from "./claude.js";
import { CodexChannel } from "./codex.js";
import { GrokChannel } from "./grok.js";
import { credential, until } from "./fixture-main.testutil.js";
import { PostOffice, TrustNeeded } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";
import { windowsOnly } from "./windowsOnly.testutil.js";

// WSP-11 refuses a snapshot root with a rule file in a folder above the home. The developer's own `~/.claude/CLAUDE.md` is that above the
// stand-in home (which has to sit in the real home: a temp folder can fail the ACL check), so only those files are hidden from `existsSync`.
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const own = ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "AGENTS.md", ".claude/AGENTS.md"].map((name) => join(homedir(), name).toLowerCase());
  return { ...real, existsSync: (path: Parameters<typeof real.existsSync>[0]) => !own.includes(String(path).toLowerCase()) && real.existsSync(path) };
});
useOfficeHooks();

/**
 * M2-AC15, ARM-9, CH-1: the CLIs' own files in the home stay whole across a run. Each CLI is a fake process that records what it was started with.
 * Not tested: the real home is not hashed (live sessions change it), so code that read `homedir()` at import time would escape this test; the
 * owner policy reaches only the claude run (the post office opens no other CLI yet); these tests skip where there is no containment (macOS, PO-12);
 * the redirecting arguments checked are the ones named in `expectNotRedirected`, not every flag a CLI has.
 */
const fakeClaude = pathToFileURL(fileURLToPath(new URL("../../test/fakes/claude.mjs", import.meta.url))).href;
const VENDOR_VARIABLES = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "XDG_CONFIG_HOME", "APPDATA"] as const;
const OWNER_POLICY = JSON.stringify({ version: 1, models: [{ cli: "claude", model: "*", kinds: ["build", "review"] }, { cli: "codex", model: "*", kinds: ["review"] }] });
const dirs: string[] = [];
const scratch = (prefix: string, parent = tmpdir()) => { const dir = mkdtempSync(join(parent, prefix)); dirs.push(dir); return dir; };
// The stand-in home sits in the real home: the trust store (C5) refuses a folder another user can write, as a temp folder may be.
const realHome = homedir();

/** The PATH without any folder that holds a vendor CLI, so a fake's lookups never reach a real vendor path (C3). */
const VENDOR_COMMANDS = ["claude", "codex", "grok", "agy"];
const cleanPath = () => (process.env.PATH ?? "").split(delimiter).filter((dir) => dir && !VENDOR_COMMANDS.some((name) => ["", ".exe", ".cmd", ".bat", ".ps1"].some((ext) => exists(join(dir, name + ext))))).join(delimiter);

/** Kills each recorded fake with its process tree and waits until it is gone, so Windows can delete the folders it held open (C2). */
function stopRecorded(): void {
  const pids = new Set(logs.splice(0).flatMap((log) => (exists(log) ? observed(log).map((run) => run.pid) : [])));
  for (const pid of pids) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    const end = Date.now() + 5000;
    while (Date.now() < end) { try { process.kill(pid, 0); } catch { break; } spawnSync(process.execPath, ["-e", "setTimeout(()=>{},50)"]); }
    let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) throw new Error(`fake process ${pid} is still running`);
  }
}

/** The channels a test opened and each guardian's pid, noted while it runs, so the teardown can wait for both (C1). */
const opened: { channel: { close(): Promise<void> }; guardian: number | undefined }[] = [];
const track = <T extends { close(): Promise<void>; guardian?: { pid: number } }>(channel: T): T => { opened.push({ channel, guardian: undefined }); const entry = opened[opened.length - 1]!; const note = () => { entry.guardian ??= channel.guardian?.pid; }; note(); noters.push(note); return channel; };
const noters: (() => void)[] = [];
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** After the fakes are stopped: closes each channel (bounded), then waits until its guardian is gone. A guardian still alive is a failure. */
async function stopChannels(): Promise<void> {
  noters.splice(0).forEach((note) => note());
  const failures: unknown[] = [];
  for (const { channel, guardian } of opened.splice(0)) {
    try { await Promise.race([channel.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("channel did not close in 10 s")), 10_000).unref())]); } catch (error) { failures.push(error); }
    if (guardian === undefined) continue;
    const end = Date.now() + 10_000;
    while (isAlive(guardian) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
    if (isAlive(guardian)) failures.push(new Error(`guardian ${guardian} is still running`));
  }
  if (failures.length > 0) throw new AggregateError(failures, "channel or guardian was left behind");
}

/** The fake's whole launch environment (C2): the fixture's own variables and the OS and tool paths it needs, never the parent's other values. */
const ALLOWED = ["SystemRoot", "windir", "TEMP", "TMP", "ComSpec", "PATHEXT", "SystemDrive", "ProgramData", "LOCALAPPDATA", ...VENDOR_VARIABLES, "SHADOW_ARMY_SNAPSHOTS", "PATH"];
const fakeEnvironment = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([key]) => ALLOWED.some((name) => name.toLowerCase() === key.toLowerCase())));
const MARKER = "SA_TEST_PARENT_MARKER";

/** The files each CLI keeps in the home: its settings, its rule file, its state, and one nested folder, one empty folder. */
const VENDOR_FILES: Record<string, string> = {
  ".grok/config.toml": `model = "grok-test"\n`,
  ".grok/AGENTS.md": "# Grok rules\n",
  ".grok/sessions/01a183c7/updates.jsonl": `{"type":"update"}\n`,
  ".claude/settings.json": `{ "permissions": { "defaultMode": "default" }, "env": { "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "0" } }\n`,
  ".claude/CLAUDE.md": "# The owner's own rules\r\nKeep answers short.\n",
  ".claude/projects/x/memory/MEMORY.md": "- a remembered fact\n",
  ".claude.json": `{ "numStartups": 3 }\n`,
  ".codex/config.toml": `model = "gpt-test"\napproval_policy = "on-request"\n`,
  ".codex/AGENTS.md": "# Codex rules\n",
  ".codex/sessions/2026/01/01/rollout.jsonl": `{"type":"session_meta"}\n`,
};
const EMPTY_FOLDERS = [".claude/todos", ".codex/log", ".grok/cache", "AppData/Roaming"];

function seed(home: string): void {
  for (const [path, text] of Object.entries(VENDOR_FILES)) { mkdirSync(join(home, path, ".."), { recursive: true }); writeFileSync(join(home, path), text); }
  for (const path of EMPTY_FOLDERS) mkdirSync(join(home, path), { recursive: true });
}

/** Every folder and file under the home, a file by the SHA-256 of its bytes: an added, removed or changed path shows. */
function hashes(home: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), name = relative(home, path).split("\\").join("/");
      if (entry.isDirectory()) { found[name] = "folder"; walk(path); } else found[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(home);
  return found;
}

/** Only the values the assertions need are recorded: the vendor variables, whether a policy key is present, the arguments, the folder and the pid. */
function recorder(log: string, target: string): string {
  const entry = join(scratch("vendor-recorder-"), "recorder.mjs");
  writeFileSync(entry, `import { appendFileSync } from "node:fs";
const env = Object.fromEntries(${JSON.stringify(VENDOR_VARIABLES)}.map((name) => [name, process.env[name]]));
const marker = Object.keys(process.env).some((key) => key.toUpperCase() === "SA_TEST_PARENT_MARKER");
const policy = Object.keys(process.env).some((key) => key.toUpperCase() === "SHADOW_POLICY");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ env, policy, marker, args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid }) + "\\n");
await import(${JSON.stringify(target)});
`);
  return entry;
}
const logs: string[] = [];
const observed = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { env: Record<string, string>; policy: boolean; marker: boolean; args: string[]; cwd: string; pid: number });

let home: string;
let before: Record<string, string>;
let wanted: Record<string, string>;
beforeEach(() => {
  home = scratch(".sa-test-vendor-home-", realHome);
  seed(home);
  before = hashes(home);
  wanted = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), GROK_HOME: join(home, ".grok"), XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData", "Roaming") };
  for (const [name, value] of Object.entries(wanted)) vi.stubEnv(name, value);
  vi.stubEnv("SHADOW_POLICY", OWNER_POLICY);
  vi.stubEnv("PATH", cleanPath());
  // Shadow Army's own snapshots stay out of the stand-in home, which holds the CLIs' files only.
  vi.stubEnv("SHADOW_ARMY_SNAPSHOTS", scratch(".sa-test-vendor-snapshots-", realHome));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // The stop comes before any folder is removed; a fake that will not die or a folder that will not go fails the test, never passes silently.
  const failures: unknown[] = [];
  try { stopRecorded(); } catch (error) { failures.push(error); }
  try { await stopChannels(); } catch (error) { failures.push(error); }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (error) { failures.push(error); } }
  if (failures.length > 0) throw new AggregateError(failures, "stand-in folders or fake processes were left behind");
});

/** Neither the fake's environment nor its arguments name a config other than the owner's own, and neither carries the policy. */
function expectNotRedirected(runs: ReturnType<typeof observed>): void {
  expect(runs.length).toBeGreaterThan(0);
  for (const run of runs) {
    for (const name of VENDOR_VARIABLES) expect(run.env[name]).toBe(wanted[name]);
    expect(run.policy).toBe(false);
    // `--settings` is claude's inline overlay (CH-2), never a path to a rewritten copy; no argument names a config folder or file.
    run.args.forEach((arg, i) => { if (run.args[i - 1] === "--settings") expect(arg.startsWith("{")).toBe(true); });
    expect(run.args.filter((arg) => /config[-_]?(dir|file)|--profile|CODEX_HOME|^(-c|--config|--mcp-config|--setting-sources)$/i.test(arg))).toEqual([]);
  }
}

describe("vendor files stay whole (M2-AC15)", () => {
  windowsOnly("leaves every claude file in the home as it was after starting, messaging, stopping and closing each soldier", async () => {
    const log = join(scratch("vendor-log-"), "claude.jsonl"); logs.push(log);
    const roster = makeRoster({
      scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false },
      smith: { cli: "claude", model: "smith-1", roles: ["build", "review"], write: true },
    });
    const repo = makeRepo(); repos.push(repo);
    const launched: ChannelOptions[] = [];
    const tools: ChannelEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, trustHome: scratch(".sa-test-vendor-trust-", realHome), channelFactory: (options) => {
      launched.push(options);
      return new ClaudeChannel({ ...options, onEvent: (event) => { if (event.type === "tool_call") tools.push(event); options.onEvent(event); }, interruptTimeoutMs: 500, command: { file: process.execPath, args: [recorder(log, fakeClaude)] } });
    } });
    offices.push(office);
    // #225: the first start raises the trust card; the owner's acceptance is given as the trust tests give it, then the soldiers open.
    const shown = await office.open("scout").then(() => undefined, (error: unknown) => { expect(error).toBeInstanceOf(TrustNeeded); return (error as TrustNeeded).answer.trust; });
    expect(shown).toBeDefined();
    await office.trust(shown!.card, shown!.rows.flatMap((row) => row.kind === "file" ? [row.hash!] : []));
    await office.open("scout");
    await office.open("smith", { claims: ["src/a.ts"] });
    for (const key of ["scout", "smith"]) expect((await office.send(key, "hello")).status).toBe("completed");
    // A stop: the fake writes in its folder and waits, so the turn ends only with the interrupt.
    const stopped = office.send("scout", "partial");
    await until(() => tools.length > 0);
    await office.interrupt("scout");
    expect((await stopped).status).toBe("interrupted");
    await office.closeSession("scout");
    await office.closeSession("smith");
    await office.close();
    expect(hashes(home)).toEqual(before);
    const runs = observed(log);
    // One start per soldier, and the version probe's own: each is checked.
    expect(runs.filter((run) => !run.args.includes("--version")).map((run) => run.cwd)).toHaveLength(2);
    expectNotRedirected(runs);
    expect(launched.every((options) => !Object.keys((options as ChannelOptions & { env?: NodeJS.ProcessEnv }).env ?? {}).some((key) => key.toUpperCase() === "SHADOW_POLICY"))).toBe(true);
  }, 60_000);

  // The post office opens only claude soldiers in M1 (`codex live channels are not implemented`), so the other two channels are driven on
  // their own, with the environment the post office gives every channel (`soldierEnvironment`). Their fakes are real processes
  // that answer the vendor's protocol: a prompt "hold" stays open until the stop.
  const CODEX_FAKE = `import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const thread = "01a24852-b536-7a52-8109-8f4b03de8412";
let turns = 0, open;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.method === "initialize") send({ id: frame.id, result: { userAgent: "shadow_army/0.172.0 (fake)" } });
  else if (frame.method === "thread/start") send({ id: frame.id, result: { thread: { id: thread, cliVersion: "0.172.0" }, model: frame.params.model } });
  else if (frame.method === "turn/start") {
    const id = "turn-" + ++turns;
    send({ id: frame.id, result: { turn: { id, items: [], status: "inProgress", error: null } } });
    if (frame.params.input[0].text === "hold") { open = id; send({ method: "item/agentMessage/delta", params: { threadId: thread, turnId: id, itemId: "m", delta: "holding" } }); }
    else send({ method: "turn/completed", params: { threadId: thread, turn: { id, items: [], status: "completed", error: null } } });
  } else if (frame.method === "turn/interrupt") {
    send({ id: frame.id, result: {} });
    if (open) send({ method: "turn/completed", params: { threadId: thread, turn: { id: open, items: [], status: "interrupted", error: null } } });
    open = undefined;
  }
}
`;
  const GROK_FAKE = `import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const session = "01a183c7-5b2e-7c30-ac1e-13815a77a3eb";
let open;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.method === "initialize") send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [], _meta: { agentVersion: "1.0.106" } } });
  else if (frame.method === "session/new") send({ id: frame.id, result: { sessionId: session, models: null, configOptions: [{ id: "model", currentValue: "grok-test" }] } });
  else if (frame.method === "session/set_config_option") send({ id: frame.id, result: {} });
  else if (frame.method === "session/prompt") {
    if (frame.params.prompt[0].text === "hold") { open = frame.id; send({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "holding" } } } }); }
    else send({ id: frame.id, result: { stopReason: "end_turn" } });
  } else if (frame.method === "session/cancel" && open !== undefined) { send({ id: open, result: { stopReason: "cancelled" } }); open = undefined; }
}
`;
  const channels = [
    { cli: "codex", fake: CODEX_FAKE, make: (options: ChannelOptions & { command: { file: string; args: string[] } }) => new CodexChannel(options) },
    { cli: "grok", fake: GROK_FAKE, make: (options: ChannelOptions & { command: { file: string; args: string[] } }) => new GrokChannel(options) },
  ];
  windowsOnly.each(channels)("leaves every $cli file in the home as it was after starting, messaging, stopping and closing the channel", async ({ cli, fake, make }) => {
    vi.stubEnv(MARKER, "parent-only");
    const log = join(scratch("vendor-log-"), `${cli}.jsonl`); logs.push(log);
    const script = join(scratch(`vendor-${cli}-`), `${cli}-fake.mjs`);
    writeFileSync(script, fake);
    const events: ChannelEvent[] = [];
    const repo = makeRepo(); repos.push(repo);
    const channel = track(make({ cwd: repo.dir, model: cli === "grok" ? "grok-test" : "gpt-test", instructions: "Standing instructions.", env: fakeEnvironment(), onEvent: (event) => events.push(event),
      command: { file: process.execPath, args: [recorder(log, pathToFileURL(script).href)] } } as never));
    expect((await channel.send("hello")).status).toBe("completed");
    const stopped = channel.send("hold");
    await until(() => events.some((event) => event.type === "text" && event.data === "holding"));
    await channel.interrupt();
    expect((await stopped).status).toBe("interrupted");
    await channel.close();
    expect(hashes(home)).toEqual(before);
    const runs = observed(log);
    expectNotRedirected(runs);
    // C2: a value set only in the parent never reaches the fake.
    expect(runs.every((run) => !run.marker)).toBe(true);
    expect(runs[0]!.args).toContain(cli === "codex" ? "app-server" : "stdio");
  }, 60_000);

  it("notices a change: an untouched copy matches, and a file rewritten, one added or removed, and a folder added or removed each differ", () => {
    const untouched = scratch("vendor-copy-"); seed(untouched);
    expect(hashes(untouched)).toEqual(before);
    const edits: [string, (path: string) => void][] = [
      ["rewritten", (path) => writeFileSync(join(path, ".codex/config.toml"), `model = "other"\n`)],
      ["added", (path) => writeFileSync(join(path, ".claude/new.json"), "{}")],
      ["same length", (path) => writeFileSync(join(path, ".claude.json"), `{ "numStartups": 4 }\n`)],
      ["removed", (path) => rmSync(join(path, ".claude/CLAUDE.md"))],
      ["folder added", (path) => mkdirSync(join(path, ".grok/new"))],
      ["removed folder", (path) => rmSync(join(path, ".codex/log"), { recursive: true })],
    ];
    for (const [, edit] of edits) {
      const copy = scratch("vendor-copy-"); seed(copy);
      edit(copy);
      expect(hashes(copy)).not.toEqual(before);
    }
  });
});
