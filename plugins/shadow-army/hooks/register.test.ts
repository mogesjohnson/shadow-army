import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnResult, WriteOutcome } from "../../../src/v2/channel.js";

/** A turn result in the post office's own type, so a fake cannot drift from what the card reads. */
const turn = (summary: string, write?: Partial<WriteOutcome>): TurnResult => ({
  status: "completed", text: summary, refusal: false, summary,
  ...(write ? { write: { worktree: "w", branch: "shadow/tank", base: "b", claims: ["src/**"], inScope: [], outOfScope: [], reverted: false, leaseLost: false, uncommittedIgnored: false, diff: "", applicable: true, ...write } } : {}),
});

type Handler = (...args: any[]) => any;
/** Lets every promise now ready run, and the timers of the fake's own tasks. */
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0)); };
const URL_ = "http://127.0.0.1:4321";
const SOLDIERS = [
  { key: "claude-sonnet", name: "Tank", roles: ["build"], supported: true },
  { key: "grok", name: "Beru", roles: ["review"], supported: true },
  { key: "codex", name: "Igris", roles: ["build"], supported: false },
];

const BIN = process.platform === "win32" ? "C:\\tools\\bin" : "/usr/local/bin";
const HOME_ = process.platform === "win32" ? "C:\\Users\\me" : "/home/me";
const PATH_SEPARATOR = process.platform === "win32" ? ";" : ":";
const exeIn = (dir: string, name: string) => `${dir}${dir.includes("\\") ? "\\" : "/"}${name}${process.platform === "win32" ? ".exe" : ""}`;
const toolOf = (argv0: string) => /([^\\/]+?)(?:\.exe)?$/.exec(argv0)![1]!;

/** A fake `$`: the relay's stream, the loopback endpoint and the clock are scripted; nothing real runs. */
type Env = {
  cwd?: string; git?: string; hang?: string; host?: string;
  /** What each tool prints for `--version`, or `missing` (not on PATH), `unspawnable` (found, but cannot start), `hang` (never ends). */
  tools?: Record<string, string>;
  /** An exit code for a tool's `--version`, and what it prints when it is `0`. */
  exits?: Record<string, number>;
  vars?: Record<string, string>; settingsEnv?: Record<string, string>; settingsReads?: { count: number };
  refuse?: string;
  /** A command that fails as a refusal after it was recorded (C10). */
  refuseOn?: string;
  /** What the trust question's answer is; an Error rejects it, a promise waits (ARM-7). */
  answer?: string | Error | Promise<string>;
  /** The test's own `open` answer is used, not the stand-in's. */
  ownOpen?: boolean;
  /** Directories where node and git are found, as listed in PATH. */
  dirs?: string[];
  /** `fetch` rejects with this after the first answer. */
  transport?: string;
  /** The relay's end waits for this gate; a promise that never settles leaves it unconfirmed. */
  gate?: Promise<void>;
  /** The relay ends on its own once this settles, as after its client closed its post office; a rejection fails its stream. */
  ends?: Promise<void>;
  /** What that relay reports of its post office's exit before it ends, `none` for no report or `garbled` for a line that is not JSON (C5); default code 0. */
  office?: { code: number | null; signal: string | null } | "none" | "garbled";
  /** That relay's own terminal result; default code 0. */
  result?: { code: number | null; signal: string | null };
  /** The relay starts but never reports ready. Read at each start, so a test can change it between two. */
  silent?: boolean;
  /** The relay reports ready only once this settles. */
  late?: Promise<void>;
  /** Where a path really lands (a link, a junction, an 8.3 name or another case); a path not listed lands on itself. */
  real?: Record<string, string>;
  /** Paths that lead nowhere: `$.fs.stat` rejects them. */
  unresolved?: string[];
  /** Paths that are there but land nowhere (a dangling link, or a real path the host withholds): `$.fs.stat` answers without `realPath`. */
  dangling?: string[];
  /** File contents `$.fs.read` returns (git's metadata files); a path not listed, or listed as `undefined`, rejects `ENOENT`. */
  files?: Record<string, string | undefined>;
  /** The folders `$.fs.list` lists, by name; a path not listed rejects `ENOENT`. */
  lists?: Record<string, string[]>;
  /** Chunks the relay yields before `ready`, and after it. */
  before?: any[]; after?: any[];
  /** `false`: the relay ends without reporting ready. */
  ready?: boolean;
  /** The folder the relay reports as its root; default `/repo`. */
  root?: string;
  /** PO-16: what the one-shot sweep does; `off` keeps the shipped (disabled) launcher. */
  sweep?: { out: string; code: number | null } | "throw" | "hang" | "hang-reject" | "hang-stall" | "hang-echo" | "read-reject" | "read-empty" | "off";
  /** Output the relay yields after its post office closes: a cut-off last event. */
  tail?: string;
  /** The relay ends at once with this on stderr, as after a lock refusal. */
  startRefusal?: string;
  /** What the relay writes to stderr after its post office closes. */
  stderr?: string;
};
async function mod(respond: (command: any) => unknown = () => ({}), env: Env = {}) {
  vi.resetModules();
  const { register, useSweepLauncher } = await import("./register.js");
  const handlers: Record<string, Handler> = {};
  const on = (name: string, optionsOrHandler: unknown, maybe?: Handler) => {
    handlers[name] = (maybe ?? optionsOrHandler) as Handler;
    return { catch: (fallback: Handler) => { handlers[`${name}.catch`] = fallback; } };
  };
  register(on as never);
  const spawns: any[] = [];
  const sweeps: any[] = [];
  const sweepsStopped: number[] = [];
  let exitSweep: (value: unknown) => void = () => {};
  const stops: (() => void)[] = [];
  const probes: any[] = [];
  const killed: string[] = [];
  const relaysEnded: string[] = [];
  const commands: any[] = [];
  /** Every request sent, answered or not; `commands` holds only the answered ones. */
  const attempted: any[] = [];
  /** Relay starts and relay ends, in the order they happened. */
  const order: string[] = [];
  const logs: string[] = [];
  const asks: { question: string; options: any }[] = [];
  const registered: any[] = [];
  // The relay's stdout: `ready`, then whatever a test emits, until the mod returns the stream.
  const stdout: string[] = [];
  let wake: () => void = () => {};
  const emit = (event: Record<string, unknown>): void => { stdout.push(`${JSON.stringify(event)}\n`); wake(); };
  const claudeId = { value: "session-1" };
  const every: { ms: number; run: () => void; cancelled: boolean }[] = [];
  const after: { ms: number; run: () => void; cancelled: boolean }[] = [];
  let answered = false;
  const $ = {
    session: { id: async () => claudeId.value, cwd: async () => env.cwd ?? "/repo", version: async () => env.host ?? "2.1.294" },
    env: { get: async (name: string) => env.vars?.[name] ?? ({ PATH: (env.dirs ?? [BIN]).join(PATH_SEPARATOR), HOME: HOME_, USERPROFILE: HOME_ } as Record<string, string>)[name] },
    settings: { read: async () => { if (env.settingsReads) env.settingsReads.count++; return { env: env.settingsEnv ?? {} }; } },
    plugin: { root: "/x/plugins/shadow-army" },
    fs: {
      exists: async (path: string) => {
        const exe = /^(.*)[\\/](node|git)(?:\.exe)?$/.exec(path);
        if (exe) return (env.dirs ?? [BIN]).includes(exe[1]!) && env.tools?.[exe[2]!] !== "missing";
        return env.git === undefined || path === `${env.git}/.git` || path.includes("/dist/");
      },
      stat: async (path: string, options?: { resolve?: boolean }) => {
        const exe = /^(.*)[\\/](node|git)(?:\.exe)?$/.exec(path);
        const there = !env.unresolved?.includes(path) && (!exe || ((env.dirs ?? [BIN]).includes(exe[1]!) && env.tools?.[exe[2]!] !== "missing"));
        if (!there) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        if (env.dangling?.includes(path)) return { kind: "other", size: 0, mtimeMs: 0, isLink: true };
        const kind = env.files?.[path] === undefined && /\.git$/.test(path) ? "directory" : "file";
        return { kind, size: 0, mtimeMs: 0, isLink: false, ...(options?.resolve ? { realPath: env.real?.[path] ?? path } : {}) };
      },
      read: async (path: string) => {
        const text = env.files?.[path];
        if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return text;
      },
      list: async (path: string) => {
        const names = env.lists?.[path];
        if (!names) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return names.map((name) => ({ name, kind: "directory", size: 0, mtimeMs: 0, isLink: false }));
      },
    },
    clock: {
      every: (ms: number, run: () => void) => { const t = { ms, run, cancelled: false }; every.push(t); return { cancel() { t.cancelled = true; } }; },
      after: (ms: number, run: () => void) => { const t = { ms, run, cancelled: false }; after.push(t); return { cancel() { t.cancelled = true; } }; },
    },
    ui: { log: (line: string) => logs.push(line), ask: async (question: string, options: unknown) => { asks.push({ question, options }); if (env.answer instanceof Error) throw env.answer; return await (env.answer ?? "Trust these files"); } },
    command: { register: async (spec: unknown) => { registered.push(spec); } },
    process: {
      spawn: (options: { argv: string[] }) => {
        if (options.argv[1] === "--version") {
          probes.push(options);
          const name = toolOf(options.argv[0]!);
          const tool = env.tools?.[name] ?? (name === "node" ? "v22.1.0" : "git version 2.43.0");
          if (tool === "unspawnable") throw new Error("cannot start");
          let end: () => void = () => {};
          const hung = new Promise<void>((done) => { end = done; });
          const run = (async function* () {
            if (tool === "hang") await hung; else yield { stream: "stdout", text: tool + "\n" };
            return { code: env.exits?.[name] ?? 0, signal: null };
          })();
          const origin = run.return.bind(run);
          run.return = (async (value: unknown) => { killed.push(name); end(); return origin(value as never); }) as typeof run.return;
          return run;
        }
        if (options.argv[1]?.endsWith("sweepMain.js")) {
          sweeps.push(options);
          if (env.sweep === "throw") throw new Error("spawn failed");
          if (env.sweep === "hang" || env.sweep === "hang-reject" || env.sweep === "hang-stall" || env.sweep === "hang-echo") {
            // An iterator whose next() settles only when the test reports the process's exit (`exitSweep`), not after
            // return(); the stop ends the process (terminal exit), rejects, never settles, or echoes its argument as a
            // bare generator does, which is no evidence that the process ended (C5).
            const how = env.sweep;
            return {
              [Symbol.asyncIterator]: () => ({ next: () => new Promise((done) => { exitSweep = (value) => done({ done: true, value }); }) }),
              return: (value: unknown) => {
                sweepsStopped.push(1);
                return how === "hang" ? Promise.resolve({ done: true, value: { code: null, signal: "SIGTERM" } })
                  : how === "hang-echo" ? Promise.resolve({ done: true, value })
                  : how === "hang-reject" ? Promise.reject(new Error("no")) : new Promise(() => {});
              },
            };
          }
          if (env.sweep === "read-reject" || env.sweep === "read-empty") {
            // C7: a launched sweep whose read rejects, or ends with neither an exit code nor a signal; its stop echoes
            // its argument as a finished generator does, which is no evidence that the process ended.
            const how = env.sweep;
            return {
              [Symbol.asyncIterator]: () => ({ next: () => how === "read-reject" ? Promise.reject(new Error("pipe broke")) : Promise.resolve({ done: true, value: { code: null, signal: null } }) }),
              return: (value: unknown) => { sweepsStopped.push(1); return Promise.resolve({ done: true, value }); },
            };
          }
          const result = env.sweep ?? { out: "", code: 0 };
          return {
            async *[Symbol.asyncIterator]() { if (result.out) yield { stream: "stdout", text: result.out }; return { code: result.code, signal: result.code === null ? "SIGKILL" : null }; },
            return: async () => ({ done: true }),
          };
        }
        spawns.push(options);
        order.push("relay started");
        let stop: () => void = () => {};
        const closed = new Promise<void>((done) => { stop = done; });
        stops.push(() => stop());
        const relay = (async function* () {
          if (env.startRefusal) { yield { stream: "stderr", text: env.startRefusal }; return { code: 1, signal: null }; }
          if (env.late) await env.late;
          for (const chunk of env.before ?? []) yield chunk;
          if (env.ready === false) return { code: 0, signal: null };
          if (!env.silent) yield { stream: "stdout", text: `${JSON.stringify({ type: "ready", data: { url: URL_, root: env.root ?? "/repo" } })}
` };
          for (const chunk of env.after ?? []) yield chunk;
          const stopped = closed.then(() => "closed" as const);
          const ended = (env.ends ?? new Promise<void>(() => {})).then(() => "ends" as const);
          for (;;) {
            const text = stdout.shift();
            if (text !== undefined) { yield { stream: "stdout", text }; continue; }
            const next = await Promise.race([stopped, ended, new Promise<"wake">((done) => { wake = () => done("wake"); })]);
            if (next === "closed") {
              if (env.stderr) yield { stream: "stderr", text: env.stderr };
              if (env.tail) yield { stream: "stdout", text: env.tail };
              return { code: null, signal: null };
            }
            if (next === "ends") {
              order.push("relay ended on its own");
              // The relay reports the post office's exit it observed (C5); `office: "none"` is a relay ended from outside.
              if (env.office !== "none") yield { stream: "stdout", text: `${JSON.stringify({ type: "post_office_exit", data: env.office ?? { code: 0, signal: null } })}
` };
              return env.result ?? { code: 0, signal: null };
            }
          }
        })();
        const origin = relay.return.bind(relay);
        relay.return = (async (value: unknown) => { stop(); await env.gate; relaysEnded.push(options.argv[0]!); order.push("relay ended"); return origin(value as never); }) as typeof relay.return;
        return relay;
      },
    },
    http: {
      fetch: async (_url: string, init: { body: string }) => {
        attempted.push(JSON.parse(init.body));
        if (env.refuse) throw new Error(env.refuse);
        if (env.transport && answered) throw new Error(env.transport);
        answered = true;
        const command = JSON.parse(init.body);
        if (command.action === env.refuseOn) { commands.push(command); throw new Error("web fetch is not allowed"); }
        commands.push(command);
        if (command.action === env.hang) await new Promise(() => {});
        if (command.action === "army") return { ok: true, status: 200, text: JSON.stringify({ result: SOLDIERS }) };
        if (command.action === "open" && !env.ownOpen) return { ok: true, status: 200, text: JSON.stringify({ result: { session: "tank-1" } }) };
        try { return { ok: true, status: 200, text: JSON.stringify({ result: await respond(command) }) }; }
        catch (error) { return { ok: false, status: 400, text: JSON.stringify({ error: (error as Error).message }) }; }
      },
    },
  };
  // C1/C2: the real sweep caller is off; tests inject a launcher, and "off" keeps the shipped default.
  if (env.sweep !== "off") useSweepLauncher((cwd) => $.process.spawn({ argv: ["node", "sweepMain.js", cwd], cwd }) as never);
  const endRelay = () => stops.forEach((stop) => stop());
  const send = async (args: string): Promise<string> => (await handlers["command.run"]!($, { args })).text;
  /** The renewal timer the mod started once the relay was ready (HOST-2), and a tick of it. */
  const heartbeat = () => every.find((t) => !t.cancelled);
  const tick = async () => { heartbeat()!.run(); await new Promise((done) => setTimeout(done, 0)); };
  return { $, handlers, spawns, sweeps, sweepsStopped, exitSweep: (value: unknown) => exitSweep(value), endRelay, probes, killed, relaysEnded, commands, attempted, order, logs, registered, asks, send, claudeId, every, after, heartbeat, tick, emit };
}

/** PO-5, M1-AC4: a gap in a log gets one line in Claude's transcript (Codex C11). */
describe("a log failure in the owner's transcript (PO-5)", () => {
  const failed = (reason: unknown) => ({ soldier: "claude-sonnet", type: "log_failed", data: { log: "tank-1", reason } });
  const shown = async (logs: string[], count: number) => vi.waitFor(() => expect(logs.length).toBeGreaterThanOrEqual(count));

  it("renders a log_failed event as one line, once", async () => {
    const { send, emit, logs } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("claude-sonnet --claim a go");
    emit(failed("the log tank-1 could not be written: disk full"));
    // A later event the mod does show proves the stream was read past the first one.
    emit({ type: "channel_down", soldier: "claude-sonnet", data: {} });
    await vi.waitFor(() => expect(logs).toContain("Shadow Army · claude-sonnet: {}"));
    expect(logs).toEqual(["Shadow Army: logs not written · the log tank-1 could not be written: disk full", "Shadow Army · claude-sonnet: {}"]);
  });

  it("renders a refused send once: the marked log_failed event stays in the stream but the refusal owns the display (C18)", async () => {
    // eslint-disable-next-line prefer-const
    let emitRef: (event: Record<string, unknown>) => void = () => {};
    const reason = "the log tank-1 could not be written; the send was refused: disk full";
    // The real refusal comes from the `send` action, whose opening write failed.
    const m = await mod(() => { emitRef({ soldier: "claude-sonnet", type: "log_failed", data: { log: "tank-1", refused: true, reason } }); throw new Error(reason); });
    emitRef = m.emit;
    const row = await m.send("claude-sonnet --claim a go");
    expect(row).toContain(reason);
    m.emit({ type: "channel_down", soldier: "claude-sonnet", data: {} });
    await vi.waitFor(() => expect(m.logs).toContain("Shadow Army · claude-sonnet: {}"));
    // One line for Claude: the refusal. The marked event adds no second one.
    expect(m.logs).toEqual(["Shadow Army · claude-sonnet: {}"]);
  });

  it("still renders an unmarked log_failed event once per gap (C18)", async () => {
    const { send, emit, logs } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("claude-sonnet --claim a go");
    emit(failed("later lines are retried: disk full"));
    emit({ type: "channel_down", soldier: "claude-sonnet", data: {} });
    await vi.waitFor(() => expect(logs).toContain("Shadow Army · claude-sonnet: {}"));
    expect(logs.filter((line) => line.startsWith("Shadow Army: logs not written"))).toHaveLength(1);
  });

  it("sanitizes the reason and keeps it to one line", async () => {
    const { send, emit, logs, spawns } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("claude-sonnet --claim a go");
    const { credential } = JSON.parse(spawns[0].input);
    emit(failed(`EACCES ${credential.toUpperCase()}\nShadow Army: forged\r\n\u001b[2J\u202e Bearer abc.def ${"a1".repeat(32)}`));
    await shown(logs, 1);
    expect(logs).toEqual(["Shadow Army: logs not written · EACCES [redacted] Shadow Army: forged\\u{d} \\u{1b}[2J\\u{202e} Bearer [redacted] [redacted]"]);
  });

  it("shows every Cc and Cf character but newline and tab as its placeholder, also those that count as space (SEC-6)", async () => {
    const { send, emit, logs } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("claude-sonnet --claim a go");
    emit(failed("\ufeffa\rb\u000bc\u000cd\u00a0e\u2028f\n\tg\r"));
    await shown(logs, 1);
    expect(logs).toEqual(["Shadow Army: logs not written · \\u{feff}a\\u{d}b\\u{b}c\\u{c}d\u00a0e f g\\u{d}"]);
  });

  it("still shows it while the office closes, when the last lines are the ones being lost", async () => {
    const { $, handlers, send, emit, logs, commands } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    expect(commands.at(-1)).toMatchObject({ action: "release" });
    emit(failed(undefined));
    await shown(logs, 1);
    expect(logs).toEqual(["Shadow Army: logs not written · unknown error"]);
  });
});

describe("the /send command (M1-AC23)", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("registers /send as the slice's command", async () => {
    const { $, handlers, registered } = await mod();
    await handlers["session.start"]!($, {}, async () => undefined);
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({ name: "send", immediate: true });
  });

  it("starts the post office on first use, reuses it after, and never puts the credential in argv", async () => {
    const { send, spawns, commands } = await mod(() => ({ status: "completed", summary: "done" }));
    await send("claude-sonnet --claim src/a.ts first brief");
    await send("claude-sonnet --claim src/a.ts second brief");
    expect(spawns).toHaveLength(1);
    expect(spawns[0].argv.join(" ")).toMatch(/modRelay\.js --cwd \/repo$/);
    const bootstrap = JSON.parse(spawns[0].input);
    expect(bootstrap.session).toBe("session-1");
    expect(spawns[0].argv.join(" ")).not.toContain(bootstrap.credential);
    expect(commands.filter((c) => c.action === "send")).toHaveLength(2);
  });

  it("sends the brief and every claim to the named soldier, by name or key", async () => {
    const { send, commands } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("Tank --claim src/a.ts --claim docs/** write the parser");
    expect(commands.find((c) => c.action === "send")).toEqual({ action: "send", soldier: "claude-sonnet", text: "write the parser", claims: ["src/a.ts", "docs/**"] });
  });

  it("opens the soldier with the command's claims, so the post office makes it a write session", async () => {
    const { send, commands } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("Tank --claim src/a.ts --claim docs/** write the parser");
    expect(commands.find((c) => c.action === "open")).toEqual({ action: "open", soldier: "claude-sonnet", claims: ["src/a.ts", "docs/**"] });
  });

  it("sends nothing, and says why, with no claim, no brief, an unknown soldier or one that cannot build", async () => {
    const { send, spawns, commands } = await mod();
    expect(await send("")).toMatch(/^Usage: \/send/);
    expect(await send("claude-sonnet do it")).toMatch(/needs at least one --claim/);
    expect(spawns).toHaveLength(0);
    expect(await send("nobody --claim a do it")).toMatch(/unknown soldier/);
    expect(await send("grok --claim a do it")).toMatch(/Beru is not a claude soldier with the build role/);
    expect(await send("codex --claim a do it")).toMatch(/Igris is not a claude soldier/);
    expect(commands.some((c) => c.action === "send")).toBe(false);
  });

  it("takes a quoted claim with a space whole, and keeps the brief's own quotes and spacing", async () => {
    const { send, commands } = await mod(() => ({ status: "completed" }));
    await send(`Tank --claim "docs/Project Notes.md" --claim 'my dir/**' --claim plain.ts  rewrite "the notes"  now`);
    expect(commands.find((c) => c.action === "send")).toEqual({
      action: "send", soldier: "claude-sonnet", text: `rewrite "the notes"  now`, claims: ["docs/Project Notes.md", "my dir/**", "plain.ts"],
    });
  });

  it("rejects a missing or unclosed claim before opening a session", async () => {
    const { send, spawns, commands } = await mod();
    for (const args of [
      "Tank --claim", "Tank --claim ", `Tank --claim "" go`, "Tank --claim --claim a go", `Tank --claim "docs/Project Notes.md go`,
      `Tank --claim "a"b go`, `Tank --claim a --claim 'b c go`,
    ]) expect(await send(args), args).toMatch(/^Nothing sent: (--claim needs a path or glob|a quoted --claim is not closed)/);
    expect(spawns).toHaveLength(0);
    expect(commands).toHaveLength(0);
  });

  it("rejects a malformed option without contacting a running post office (#94 C8)", async () => {
    const { send, spawns, commands } = await mod(() => ({ status: "completed" }));
    await send("Tank --claim a.ts go");
    const before = commands.length;
    for (const args of [String.raw`Tank --claim "C:\Users\me\My Notes.md go`, "Tank --claim", `Tank --claim 'a'b go`]) {
      expect(await send(args), args).toMatch(/^Nothing sent: /);
    }
    expect(spawns).toHaveLength(1);
    expect(commands).toHaveLength(before);
  });

  it("shows a post office refusal as one row, with the credential redacted", async () => {
    const { send, spawns } = await mod(() => { throw new Error("claims overlap Tank's"); });
    const row = await send("claude-sonnet --claim a do it");
    expect(row).toContain("Shadow Army: claims overlap Tank's");
    expect(row).not.toContain(JSON.parse(spawns[0].input).credential);
  });

  it("releases the lease at the session's end", async () => {
    const { $, handlers, send, commands } = await mod(() => ({ status: "completed" }));
    await send("claude-sonnet --claim a do it");
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    expect(commands.at(-1)).toEqual({ action: "release", session: "session-1" });
  });
});

describe("the lease renewals (M1b-14, HOST-2, M1-AC1, M1-AC9)", () => {
  const renewals = (commands: any[]) => commands.filter((c) => c.action === "renew");

  it("renews every 10 seconds with the army's id", async () => {
    const { send, heartbeat, tick, commands } = await mod(() => ({ status: "completed" }));
    await send("claude-sonnet --claim a go");
    expect(heartbeat()!.ms).toBe(10_000);
    await tick(); await tick();
    expect(renewals(commands)).toEqual([{ action: "renew", session: "session-1" }, { action: "renew", session: "session-1" }]);
  });

  it("keeps at most one renewal waiting, and skips one that falls due meanwhile", async () => {
    const { send, tick, commands } = await mod(() => ({}), { hang: "renew" });
    await send("claude-sonnet --claim a go").catch(() => {});
    await tick(); await tick(); await tick();
    expect(renewals(commands)).toHaveLength(1);
  });

  it("stops counting a renewal as waiting after 5 seconds, and the next renewal then goes", async () => {
    const { send, tick, after, commands } = await mod(() => ({}), { hang: "renew" });
    await send("claude-sonnet --claim a go").catch(() => {});
    await tick();
    const wait = after.find((t) => t.ms === 5_000)!;
    expect(wait).toBeDefined();
    wait.run();
    await tick();
    expect(renewals(commands)).toHaveLength(2);
  });

  it("does not stop on a failed renewal and does not retry it early", async () => {
    let n = 0;
    const { send, tick, commands, heartbeat, logs } = await mod((c) => { if (c.action === "renew" && ++n === 1) throw new Error("lease busy"); return { status: "completed" }; });
    await send("claude-sonnet --claim a go");
    await tick();
    expect(renewals(commands)).toHaveLength(1);
    expect(heartbeat()).toBeDefined();
    expect(logs).toEqual([]);
    await tick();
    expect(renewals(commands)).toHaveLength(2);
  });

  it("keeps renewing with the army's id after /clear, and reuses the same post office", async () => {
    const { $, handlers, send, claudeId, tick, commands, spawns } = await mod(() => ({ status: "completed" }));
    await send("claude-sonnet --claim a go");
    claudeId.value = "session-2";
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "clear" }, async () => undefined);
    await tick();
    await send("claude-sonnet --claim a go");
    expect(commands.some((c) => c.action === "release")).toBe(false);
    expect(renewals(commands)).toEqual([{ action: "renew", session: "session-1" }]);
    expect(spawns).toHaveLength(1);
  });

  it("keeps renewing at a resume", async () => {
    const { $, handlers, send, tick, commands } = await mod(() => ({ status: "completed" }));
    await send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "resume" }, async () => undefined);
    await tick();
    expect(commands.some((c) => c.action === "release")).toBe(false);
    expect(renewals(commands)).toHaveLength(1);
  });

  it.each(["logout", "prompt_input_exit", "other"])("stops renewing, then releases with the reason, at a %s end", async (reason) => {
    const { $, handlers, send, every, commands } = await mod(() => ({ status: "completed" }));
    await send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1", reason }, async () => undefined);
    expect(every.every((t) => t.cancelled)).toBe(true);
    expect(commands.at(-1)).toEqual({ action: "release", session: "session-1", reason });
  });

  it("releases with the army's id even when Claude's id has changed", async () => {
    const { $, handlers, send, claudeId, commands } = await mod(() => ({ status: "completed" }));
    await send("claude-sonnet --claim a go");
    claudeId.value = "session-2";
    await handlers["session.end"]!($, { sessionId: "session-2", reason: "logout" }, async () => undefined);
    expect(commands.at(-1)).toMatchObject({ action: "release", session: "session-1" });
  });

  it("starts no army when a logout comes while the first command awaits the session (C1)", async () => {
    const { $, handlers, send, spawns, every, commands } = await mod(() => ({ status: "completed" }));
    let open!: () => void;
    const gate = new Promise<void>((done) => { open = done; });
    $.session.cwd = async () => { await gate; return "/repo"; };
    const pending = send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "logout" }, async () => undefined);
    open();
    expect(await pending).toMatch(/army ended/);
    expect(spawns).toHaveLength(0);
    expect(every).toHaveLength(0);
    expect(commands).toHaveLength(0);
  });

  it("starts the army normally when a /clear comes while the first command awaits the session (C1)", async () => {
    const { $, handlers, send, spawns, heartbeat } = await mod(() => ({ status: "completed" }));
    let open!: () => void;
    const gate = new Promise<void>((done) => { open = done; });
    $.session.cwd = async () => { await gate; return "/repo"; };
    const pending = send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "clear" }, async () => undefined);
    open();
    expect(await pending).toMatch(/completed/);
    expect(spawns).toHaveLength(1);
    expect(heartbeat()).toBeDefined();
  });

  it("releases a relay that reports ready after a logout with the logout reason (C2)", async () => {
    const { $, handlers, send, every, commands } = await mod(() => ({ status: "completed" }));
    let open!: () => void;
    const gate = new Promise<void>((done) => { open = done; });
    const probe = $.process.spawn;
    $.process.spawn = ((options: { argv: string[] }) => options.argv[1] === "--version" ? probe(options) : (async function* () {
        await gate;
        yield { stream: "stdout", text: `${JSON.stringify({ type: "ready", data: { url: URL_, root: "/repo" } })}\n` };
      })()) as never;
    const pending = send("claude-sonnet --claim a go");
    await new Promise((done) => setTimeout(done, 0));
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "logout" }, async () => undefined);
    open();
    expect(await pending).toMatch(/ended/);
    await new Promise((done) => setTimeout(done, 0));
    expect(commands).toEqual([{ action: "release", session: "session-1", reason: "logout" }]);
    expect(every).toHaveLength(0);
  });

  it("registers nothing, starts nothing and sends nothing in a session that is not interactive (M1-AC9)", async () => {
    const { $, handlers, registered, spawns, commands, every } = await mod();
    await handlers["session.start"]!($, { isInteractive: false }, async () => undefined);
    const next = vi.fn(async () => undefined);
    await handlers["command.run"]!($, { args: "claude-sonnet --claim a go" }, next);
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "logout" }, async () => undefined);
    expect(registered).toEqual([]);
    expect(next).toHaveBeenCalled();
    expect(spawns).toEqual([]);
    expect(commands).toEqual([]);
    expect(every).toEqual([]);
  });

  it("still registers when isInteractive is false but a surface is present", async () => {
    const { $, handlers, registered } = await mod();
    await handlers["session.start"]!($, { isInteractive: false, surface: "pane" }, async () => undefined);
    expect(registered).toHaveLength(1);
  });
});

describe("the summary card (M1-AC25, SEC-6)", () => {
  it("holds the soldier, at most five summary lines, the log path and the files applied", async () => {
    const summary = ["1", "2", "3", "4", "5", "6", "7"].join("\n");
    const { send } = await mod(() => turn(summary, { apply: { applied: true, files: [{ change: "M", path: "src/a.ts" }, { change: "A", path: "src/b.ts" }] } }));
    const row = await send("claude-sonnet --claim src/** go");
    expect(row).toBe(`Shadow Army · Tank · completed\n1\n2\n3\n4\n5\nLog: /repo/.shadow/v2/logs/tank-1.jsonl\nApplied: src/a.ts, src/b.ts`);
  });

  it("shows the applied files and the warning when the office failed after the apply (#92 C6)", async () => {
    const { send } = await mod(() => ({ ...turn("s", { apply: { applied: true, files: [{ change: "M", path: "src/a.ts" }] } }), logFailure: "post office log failed: disk full" }));
    const row = await send("claude-sonnet --claim src/** go");
    expect(row).toContain("\nApplied: src/a.ts\nWarning: post office log failed: disk full");
  });

  it("gives the reason when nothing was applied, and names a reverted file", async () => {
    const { send } = await mod(() => turn("s", { outOfScope: ["docs/x.md"], reverted: true, apply: { applied: false, reason: "your folder has changes to the same files", clashes: ["src/a.ts"] } }));
    const row = await send("claude-sonnet --claim src/** go");
    expect(row).toContain("Not applied: your folder has changes to the same files: src/a.ts");
    expect(row).toContain("Reverted, outside its claims: docs/x.md");
  });

  it("warns, with every affected path, when taking the edits back out failed (#94 C9)", async () => {
    const reason = "index.lock exists; taking the edits back out failed too";
    const { send } = await mod(() => turn("s", { apply: { applied: false, reason, clashes: [], left: ["run.log", "src/a.ts"] } }));
    const row = await send("claude-sonnet --claim src/** go");
    expect(row).not.toContain("Not applied");
    expect(row).toContain(`Warning: your folder was NOT put back (${reason}). These files may still carry the soldier's edits: run.log, src/a.ts`);
  });

  it("shows each Cc and Cf character as a placeholder and keeps newline and tab", async () => {
    const hostile = "a\u001b[31mred‮drawer​z\ttab\nnext\u0007";
    const { send } = await mod(() => turn(hostile, { apply: { applied: true, files: [{ change: "A", path: "we‮ird.ts" }] } }));
    const row = await send("claude-sonnet --claim src/** go");
    expect(row).toContain("a\\u{1b}[31mred\\u{202e}drawer\\u{200b}z\ttab\nnext\\u{7}");
    expect(row).toContain("we\\u{202e}ird.ts");
    expect(row).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f​‮]/);
  });

  it("gives the error as the reason for a failed turn with no summary", async () => {
    const { send } = await mod(() => ({ status: "failed", error: { message: "read-only guard failed" } }));
    expect(await send("claude-sonnet --claim a go")).toBe("Shadow Army · Tank · failed\nno summary\nLog: /repo/.shadow/v2/logs/tank-1.jsonl\nNot applied: read-only guard failed");
  });

  it("names the failure even when the soldier wrote partial text and the audit left no write result (M1-AC27)", async () => {
    const { send } = await mod(() => ({ status: "failed", summary: "I edited README.md", error: { message: "guard: README.md changed outside the claims" } }));
    const row = await send("claude-sonnet --claim src/** go");
    expect(row).toContain("I edited README.md\n");
    expect(row).toContain("Not applied: guard: README.md changed outside the claims");
  });

  it("names the log under the root the relay reports, not Claude's folder or an alias of it (M1-AC25, W12-5)", async () => {
    const { send, spawns } = await mod(() => turn("s"), { cwd: "/alias/app", root: "/real/repo" });
    expect(await send("claude-sonnet --claim a.ts go")).toContain("\nLog: /real/repo/.shadow/v2/logs/tank-1.jsonl\n");
    expect(spawns[0].argv.at(-1)).toBe("/alias/app");
  });

  it("shows the audit's error when the turn has a reply but no write outcome (W12-6a)", async () => {
    const { send } = await mod(() => ({ ...turn("I edited it"), error: { kind: "other", message: "claim audit could not complete: a folder on its path is a link" } }));
    const row = await send("claude-sonnet --claim a go");
    expect(row).toContain("I edited it\nError: claim audit could not complete: a folder on its path is a link\n");
    expect(row).toContain("Not applied: claim audit could not complete: a folder on its path is a link");
  });

  it("shows the error of a failed turn that has a reply, and none for a clean completion", async () => {
    const failed = await mod(() => ({ ...turn("partial", { reverted: false }), status: "failed", error: { kind: "rate_limit", message: "429 too many requests" } }));
    expect(await failed.send("claude-sonnet --claim a go")).toContain("partial\nError: 429 too many requests\n");
    const clean = await mod(() => turn("fine", { apply: { applied: true, files: [{ change: "M", path: "a.ts" }] } }));
    const row = await clean.send("claude-sonnet --claim a go");
    expect(row).not.toContain("Error:"); expect(row).not.toContain("refused");
  });

  it("names the error of a failed turn with no reply text even when the audit left a write outcome (self-review 94)", async () => {
    const { send } = await mod(() => ({ ...turn("", { reverted: false }), status: "failed", summary: "", error: { kind: "rate_limit", message: "429 too many requests" } }));
    const row = await send("claude-sonnet --claim a go");
    expect(row).toContain("no summary\nError: 429 too many requests\n");
  });

  it("marks a refusal as refused although its status is completed (W12-6b)", async () => {
    const { send } = await mod(() => ({ ...turn("I can't help with that."), refusal: true }));
    expect(await send("claude-sonnet --claim a go")).toContain("Shadow Army · Tank · completed (refused)\nI can't help with that.\n");
  });

  it("refuses a relay that reports no repository root rather than guessing the log path (C16)", async () => {
    const { send, commands } = await mod(() => turn("s"), { root: "" });
    expect(await send("claude-sonnet --claim a go")).toContain("post office sent no repository root");
    expect(commands.some((c) => c.action === "send")).toBe(false);
  });

  it("caps a CRLF summary at five lines", async () => {
    const { send } = await mod(() => turn("1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7"));
    expect(await send("claude-sonnet --claim a go")).toBe("Shadow Army · Tank · completed\n1\n2\n3\n4\n5\nLog: /repo/.shadow/v2/logs/tank-1.jsonl\nNot applied: no change was applied");
  });

  it("caps the error given as the reason at five lines, with LF and CRLF", async () => {
    for (const eol of ["\n", "\r\n"]) {
      const message = ["e1", "e2", "e3", "e4", "e5", "e6", "e7"].join(eol);
      const { send } = await mod(() => ({ status: "failed", error: { message } }));
      expect(await send("claude-sonnet --claim a go")).toBe("Shadow Army · Tank · failed\nno summary\nLog: /repo/.shadow/v2/logs/tank-1.jsonl\nNot applied: e1\ne2\ne3\ne4\ne5");
    }
  });
});

describe("relay diagnostics in the UI log (SEC-6)", () => {
  it("shows format characters in a channel event as placeholders", async () => {
    const event = { type: "error", soldier: "Ta‪nk", data: { message: "bad\u007F ‮" } };
    const { send, logs } = await mod(() => ({ status: "completed" }), { after: [{ stream: "stdout", text: `${JSON.stringify(event)}\n` }] });
    await send("claude-sonnet --claim a go");
    await new Promise((done) => setTimeout(done, 0));
    expect(logs).toEqual([`Shadow Army · Ta\\u{202a}nk: {"message":"bad\\u{7f} \\u{202e}"}`]);
  });

  it("shows a startup diagnostic with control characters as placeholders and redacts the credential", async () => {
    const secret = "a".repeat(64);
    const { send, logs } = await mod(() => ({}), { before: [{ stream: "stderr", text: `boom‮\u001B[0m ${secret}` }], ready: false });
    const row = await send("claude-sonnet --claim a go");
    expect(row).toContain("boom\\u{202e}\\u{1b}[0m [redacted]");
    expect(logs).toEqual(["Shadow Army: post office relay ended: boom\\u{202e}\\u{1b}[0m [redacted]"]);
  });
});

describe("the event stream's transcript lines", () => {
  it("shows the post office's retry notice as a plain line during backoff, not as an error", async () => {
    const harness = await mod(() => ({ status: "completed", summary: "ok" }));
    const notice = { type: "notice", soldier: "claude-sonnet", data: { kind: "retry", message: "claude-sonnet: claude is retrying (attempt 1 of 10, in 0.5 s, 529 overloaded)" } };
    const failure = { type: "error", soldier: "claude-sonnet", data: { kind: "transport", message: "lost" } };
    const probe = harness.$.process.spawn;
    harness.$.process.spawn = ((options: { argv: string[] }) => options.argv[1] === "--version" ? probe(options) : (async function* () {
        yield { stream: "stdout", text: `${JSON.stringify({ type: "ready", data: { url: URL_, root: "/repo" } })}\n` };
        yield { stream: "stdout", text: `${JSON.stringify(notice)}\n${JSON.stringify(failure)}\n` };
        await new Promise(() => {});
      })()) as never;
    await harness.send("claude-sonnet --claim a go");
    await vi.waitFor(() => expect(harness.logs).toHaveLength(2));
    expect(harness.logs[0]).toBe("Shadow Army: claude-sonnet: claude is retrying (attempt 1 of 10, in 0.5 s, 529 overloaded)");
    expect(harness.logs[0]).not.toMatch(/error|\{/);
    expect(harness.logs[1]).toContain('"kind":"transport"');
  });
});

describe("review 272 C1: the policy start lines reach the transcript", () => {
  async function lines(events: Array<{ type: string; soldier?: string; data: unknown }>, wanted: number) {
    const harness = await mod(() => ({ status: "completed", summary: "ok" }));
    const probe = harness.$.process.spawn;
    const ready = { type: "ready", data: { url: URL_, root: "/repo" } };
    // The office's real order: `policy` before `ready`; the soldier's line and note after it.
    const [first, ...rest] = events;
    harness.$.process.spawn = ((options: { argv: string[] }) => options.argv[1] === "--version" ? probe(options) : (async function* () {
        yield { stream: "stdout", text: `${JSON.stringify(first)}\n${JSON.stringify(ready)}\n` };
        yield { stream: "stdout", text: rest.map((line) => `${JSON.stringify(line)}\n`).join("") };
        await new Promise(() => {});
      })()) as never;
    await harness.send("claude-sonnet --claim a go");
    await vi.waitFor(() => expect(harness.logs).toHaveLength(wanted));
    return harness.logs;
  }
  it("shows policy, then soldier_policy and policy_note, each as one plain line, and nothing for an event with no message", async () => {
    const logs = await lines([
      { type: "policy", data: { source: "default", hash: "abcdef123456", message: "soldier policy · default · abcdef123456" } },
      { type: "soldier_policy", soldier: "claude-sonnet", data: { entry: "claude *", message: "claude-sonnet · claude sonnet · entry claude * · review · read-only (orchestratorDelegate.md)" } },
      { type: "policy_note", soldier: "claude-sonnet", data: { message: "claude-sonnet: the policy holds and it takes no build" } },
      { type: "policy", data: { source: "x" } },
    ], 3);
    expect(logs).toEqual([
      "Shadow Army: soldier policy · default · abcdef123456",
      "Shadow Army: claude-sonnet · claude sonnet · entry claude * · review · read-only (orchestratorDelegate.md)",
      "Shadow Army: claude-sonnet: the policy holds and it takes no build",
    ]);
  });
  it("bounds a long note keeping its decision, and shows controls as placeholders and a credential as [redacted]", async () => {
    const long = `claude-sonnet: orchestratorDelegate.md allows build, but the soldier policy entry claude * (${"C:\\Users\\owner\\policies\\team\\".repeat(8)}policy.json) doesn't, so the policy holds and it takes no build`;
    const logs = await lines([
      { type: "policy", data: { source: "x", message: "soldier policy (environment): not valid JSON (unexpected character); no soldier starts" } },
      { type: "policy_note", soldier: "claude-sonnet", data: { message: long } },
      { type: "policy_note", soldier: "claude-sonnet", data: { message: `a\u001b[2Jb ${"f".repeat(64)}\nc` } },
      { type: "policy_note", soldier: "claude-sonnet", data: { message: "y".repeat(900) } },
    ], 4);
    expect(logs[0]).toBe("Shadow Army: soldier policy (environment): not valid JSON (unexpected character); no soldier starts");
    expect(logs[1]).toMatch(/^Shadow Army: claude-sonnet: orchestratorDelegate\.md allows build, but the soldier policy entry claude \* \(…\/policy\.json\) doesn't, so the policy holds and it takes no build$/);
    expect(logs[2]).toBe("Shadow Army: a\\u{1b}[2Jb [redacted] c");
    expect(logs[3]!.length).toBeLessThanOrEqual(215);
    expect(logs[3]).toMatch(/…$/);
  });
});

describe("the mod's preflight (HOST-2, M1b-29)", () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  const cases: [string, Parameters<typeof mod>[1], RegExp][] = [
    ["host 2.1.293", { host: "2.1.293" }, /^Shadow Army needs Claude Code 2\.1\.294 or later; this is 2\.1\.293$/],
    ["no node", { tools: { node: "missing" } }, /^Shadow Army needs Node\.js 22\.0 or later on PATH; none was found$/],
    ["Node.js 20", { tools: { node: "v20.11.0" } }, /needs Node\.js 22\.0 or later on PATH; found 20\.11\.0$/],
    ["git 2.33", { tools: { git: "git version 2.33.1" } }, /needs git 2\.34 or later on PATH; found 2\.33\.1$/],
  ];
  it.each(cases)("starts nothing with %s and shows the line naming what is needed", async (_name, env, line) => {
    const { send, spawns, logs } = await mod(() => ({}), env);
    expect(await send("claude-sonnet --claim a go")).toMatch(line);
    expect(spawns).toHaveLength(0);
    expect(logs[0]).toMatch(line);
  });

  it("ends a --version that never exits after 10 s, with its process, and says so", async () => {
    const { send, after, killed, spawns } = await mod(() => ({}), { tools: { git: "hang" } });
    const pending = send("claude-sonnet --claim a go");
    await new Promise((done) => setTimeout(done, 0));
    after.find((t) => t.ms === 10_000 && !t.cancelled)!.run();
    expect(await pending).toMatch(/git --version gave no answer in 10 s · Shadow Army needs git 2\.34 or later on PATH; none was found$/);
    expect(killed).toEqual(["git"]);
    expect(spawns).toHaveLength(0);
  });

  it.each([
    ["HTTPS_PROXY", { vars: { HTTPS_PROXY: "http://p:8080", NO_PROXY: "example.com" } }],
    ["http_proxy", { settingsEnv: { http_proxy: "http://p:8080" } }],
  ])("names %s and the entry to add, and starts nothing", async (name, env) => {
    const { send, spawns } = await mod(() => ({}), env);
    expect(await send("claude-sonnet --claim a go")).toBe(`Shadow Army: ${name} would send the army's commands through a proxy · add 127.0.0.1 to NO_PROXY · nothing started`);
    expect(spawns).toHaveLength(0);
  });

  it("starts with 127.0.0.1 in NO_PROXY", async () => {
    const { send, spawns } = await mod(() => ({ status: "completed", summary: "ok" }), { vars: { HTTPS_PROXY: "http://p:8080", NO_PROXY: "127.0.0.1,localhost" } });
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    expect(spawns).toHaveLength(1);
  });

  it("stops with Claude Code's words when it refuses every fetch, and sends nothing more", async () => {
    const { send, logs, spawns, every } = await mod(() => ({}), { refuse: "your organization's policy doesn't allow web fetch" });
    expect(await send("claude-sonnet --claim a go")).toContain("your organization's policy");
    expect(logs).toEqual(["Shadow Army can't reach its post office: Claude Code refused the request (your organization's policy doesn't allow web fetch)"]);
    expect(every.every((t) => t.cancelled)).toBe(true);
    expect(spawns).toHaveLength(1);
  });

  it("asks for no roster once Claude Code retires the army after the runtime check (C10, HOST-2)", async () => {
    let gap = 0;
    for (let hops = 0; hops < 12; hops++) {
      const env: { refuseOn?: string } = {};
      const { send, commands, spawns, heartbeat, $ } = await mod(() => ({ status: "completed", summary: "ok" }), env);
      await send("claude-sonnet --claim a go");
      env.refuseOn = "renew";
      let retired = -1;
      const log = $.ui.log;
      $.ui.log = (line: string) => { if (line.includes("refused the request")) retired = commands.length; return log(line); };
      const sending = send("claude-sonnet --claim a go");
      let wait = Promise.resolve();
      for (let i = 0; i < hops; i++) wait = wait.then(() => {});
      void wait.then(() => heartbeat()!.run());
      await sending;
      expect(retired).toBeGreaterThan(0);
      // A retirement before the runtime check starts a new army; one after it must post nothing more, the roster included.
      if (spawns.length > 1) continue;
      gap++;
      expect(commands.slice(retired)).toEqual([]);
    }
    expect(gap).toBeGreaterThan(0);
  });

  it("waits for a relay that never reports ready to close its post office, naming the step, and the next use starts a new one", async () => {
    let close!: () => void;
    const env: Env = { silent: true, ends: new Promise<void>((done) => { close = done; }) };
    const { send, after, spawns, logs, relaysEnded } = await mod(() => ({ status: "completed", summary: "ok" }), env);
    const pending = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    close();
    await pending;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/did not report ready within 60 s · step: waiting for its ready event · relay saw its post office exit \(exit code 0\)$/);
    expect(logs[0]).not.toContain("ended with its processes");
    expect(relaysEnded).toEqual([]);
    env.silent = false;
    env.ends = undefined;
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    expect(spawns).toHaveLength(2);
  });

  it("starts one post office for two uses at once, and neither sees an already-running line", async () => {
    const { send, spawns, probes } = await mod(() => ({ status: "completed", summary: "ok" }));
    const [a, b] = await Promise.all([send("claude-sonnet --claim a one"), send("claude-sonnet --claim b two")]);
    expect(a).toContain("Tank");
    expect(b).toContain("Tank");
    expect(spawns).toHaveLength(1);
    expect(probes).toHaveLength(2);
  });

  it("checks once, before the first start only", async () => {
    const { send, probes } = await mod(() => ({ status: "completed", summary: "ok" }));
    await send("claude-sonnet --claim a one");
    await send("claude-sonnet --claim a two");
    expect(probes).toHaveLength(2);
  });

  it("shows every Cc and Cf character in a refusal's words as a placeholder", async () => {
    const { send, logs } = await mod(() => ({}), { refuse: "no\u001b[31m\u202e web" });
    await send("claude-sonnet --claim a go");
    expect(logs[0]).toContain("no\\u{1b}[31m\\u{202e} web");
  });
});

describe("the mod's trust dialog (ARM-7, M1-AC13)", () => {
  const A = "a".repeat(64), B = "b".repeat(64), C = "c".repeat(64);
  const ROWS = [
    { kind: "file", name: "shadow.config.json", state: "new", hash: A },
    { kind: "file", name: "agent.md", state: "changed", hash: B },
    { kind: "file", name: "rules.md", state: "gone", hash: "" },
    { kind: "soldier", name: "Kaisel", cli: "claude", model: "opus", autonomy: "full" },
    { kind: "server", file: ".mcp.json", name: "docs", target: "npx \u001b[31m‮ evil" },
  ];
  const STALE = "the hashes are not the ones the trust card showed; nothing was accepted";
  /** The card's identity, as the post office gives one per card content (#143 C4). */
  const cardId = (rows: any[]) => `card-${rows.map((row) => (row.hash ?? "-").slice(0, 2)).join("")}`;
  /** A fake post office in #143's shape: `open` and `send` answer with the card until `trust` names it and sends its file hashes. */
  const office = (accept: (hashes: string[], state: { rows: any[] }) => unknown = () => ({ ok: true }), rows: any[] = ROWS) => {
    const state = { rows, trusted: false, accepted: [] as string[][], opened: 0, sent: 0 };
    const respond = (command: any) => {
      if (command.action === "trust") {
        if (command.card !== cardId(state.rows)) throw new Error("that trust card is no longer the one waiting; nothing was accepted");
        state.accepted.push(command.hashes);
        const result = accept(command.hashes, state);
        if ((result as { ok?: unknown } | undefined)?.ok === true) state.trusted = true;
        return result;
      }
      if (!state.trusted && (command.action === "open" || command.action === "send")) return { trust: { card: cardId(state.rows), rows: state.rows } };
      if (command.action === "open") { state.opened++; return { session: "tank-1" }; }
      if (command.action === "send") state.sent++;
      return { status: "completed", summary: "done" };
    };
    return { state, respond };
  };
  const run = "claude-sonnet --claim a go";
  const later = () => new Promise((done) => setTimeout(done, 0));
  const deferred = () => { let answer: (text: string) => void = () => {}; const promise = new Promise<string>((done) => { answer = done; }); return { promise, answer }; };

  it("shows a row per file, soldier and .mcp.json server with SEC-6 placeholders, then asks with Not now first", async () => {
    const { respond } = office();
    const { send, logs, asks } = await mod(respond, { answer: "Not now", ownOpen: true });
    await send(run);
    expect(logs).toEqual(expect.arrayContaining([
      `Shadow Army · trust · new · shadow.config.json · ${"a".repeat(12)}`, `Shadow Army · trust · changed · agent.md · ${"b".repeat(12)}`,
      "Shadow Army · trust · gone · rules.md", "Shadow Army · trust · soldier · Kaisel · claude · opus · full",
      "Shadow Army · trust · .mcp.json server · docs · npx \\u{1b}[31m\\u{202e} evil"]));
    expect(logs.join("|")).not.toContain("\u001b");
    expect(asks).toHaveLength(1);
    expect(asks[0]!.question).toBe("Trust this folder's Shadow Army files?");
    expect(asks[0]!.options.options).toEqual(["Not now", "Trust these files"]);
  });

  it("shows the soldier policy row with its source, state, hash and build added", async () => {
    const { respond } = office(undefined, [ROWS[0], { kind: "file" as const, name: "soldier policy", state: "new" as const, hash: "d".repeat(64), source: "/r/policy\u001b.json", changes: [{ soldier: "Tusk", cli: "agy", model: "gemini-x", change: "build added" }] }]);
    const { send, logs } = await mod(respond, { answer: "Not now", ownOpen: true });
    await send(run);
    expect(logs).toContain(`Shadow Army \u{b7} trust \u{b7} soldier policy \u{b7} /r/policy\\u{1b}.json \u{b7} new \u{b7} ${"d".repeat(12)} \u{b7} Tusk \u{b7} agy \u{b7} gemini-x \u{b7} build added`);
  });

  it.each([["Not now"], ["trust these files"], ["Trust these files, and more"], [""], [new Error("dismissed")]])("starts nothing on %s", async (answer) => {
    const { state, respond } = office();
    const { send } = await mod(respond, { answer: answer as string | Error, ownOpen: true });
    expect(await send(run)).toMatch(/Nothing started: the army waits for you to trust this folder's Shadow Army files/);
    expect(state).toMatchObject({ accepted: [], opened: 0, sent: 0 });
  });

  it("accepts exactly the hashes shown on the exact answer, then opens and sends", async () => {
    const { state, respond } = office();
    const { send } = await mod(respond, { answer: "Trust these files", ownOpen: true });
    expect(await send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(state).toMatchObject({ accepted: [[A, B, ""]], opened: 1, sent: 1 });
  });

  it("sends a gone row's last trusted hash as shown, the same as `sa live` does (F9)", async () => {
    const rows = ROWS.map((row: any) => row.state === "gone" ? { ...row, hash: C } : row);
    const { state, respond } = office(undefined, rows);
    const { send, logs } = await mod(respond, { answer: "Trust these files", ownOpen: true });
    expect(await send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(logs).toContain(`Shadow Army · trust · gone · rules.md · ${"c".repeat(12)}`);
    expect(state.accepted).toEqual([[A, B, C]]);
  });

  it.each([
    ["no rows", { trust: { card: "c1" } }], ["empty rows", { trust: { card: "c1", rows: [] } }], ["a null card", { trust: null }],
    ["no card identity", { trust: { rows: ROWS } }], ["a card identity that is not a plain id", { trust: { card: "a b", rows: ROWS } }],
    ["a short hash", { trust: { card: "c1", rows: [{ kind: "file", name: "agent.md", state: "new", hash: "abc" }] } }],
    ["a file that is not a policy file", { trust: { card: "c1", rows: [{ kind: "file", name: "evil.json", state: "new", hash: A }] } }],
    ["no file row", { trust: { card: "c1", rows: [ROWS[3]] } }],
    // F9: the rows `sa live` refuses, the mod refuses too: one definition in src/v2/trustRows.ts.
    ["a soldier with no model", { trust: { card: "c1", rows: [ROWS[0], { kind: "soldier", name: "Kaisel", cli: "claude", model: "", autonomy: "full" }] } }],
    ["a server with no target", { trust: { card: "c1", rows: [ROWS[0], { kind: "server", file: ".mcp.json", name: "docs", target: "" }] } }],
    ["a file row naming an empty soldier", { trust: { card: "c1", rows: [{ ...ROWS[0], soldier: "" }] } }],
  ])("shows and accepts nothing on a trust answer with %s", async (_name, answer) => {
    const accepted: unknown[] = [];
    const { send, asks } = await mod((c) => { if (c.action === "trust") accepted.push(c); return c.action === "open" ? answer : {}; }, { ownOpen: true });
    expect(await send(run)).toMatch(/trust answer is malformed; nothing was accepted and nothing started/);
    expect(asks).toHaveLength(0);
    expect(accepted).toHaveLength(0);
  });

  it.each([[{ ok: "yes" }], [{}], [undefined]])("starts nothing unless the accept answers ok: true (%j)", async (result) => {
    const { state, respond } = office(() => result);
    const { send } = await mod(respond, { answer: "Trust these files", ownOpen: true });
    expect(await send(run)).toMatch(/did not confirm the trust; nothing was accepted/);
    expect(state).toMatchObject({ opened: 0, sent: 0 });
  });

  it.each([["Not now", 0], ["Trust these files", 2]])("shows one card for two uses at once; %s answers both", async (answer, sent) => {
    const { state, respond } = office();
    const owner = deferred();
    const { send, asks } = await mod(respond, { answer: owner.promise, ownOpen: true });
    const both = Promise.all([send(run), send(run)]);
    for (let i = 0; i < 10; i++) await later();
    expect(asks).toHaveLength(1);
    owner.answer(answer);
    const results = await both;
    expect(asks).toHaveLength(1);
    expect(state.accepted).toHaveLength(sent ? 1 : 0);
    expect(state.sent).toBe(sent);
    if (!sent) for (const result of results) expect(result).toMatch(/Nothing started: the army waits for you/);
  });

  it("accepts nothing and opens nothing when the army ends while the question is open", async () => {
    const { state, respond } = office();
    const owner = deferred();
    const { send, handlers, $ } = await mod(respond, { answer: owner.promise, ownOpen: true });
    const result = send(run);
    for (let i = 0; i < 10; i++) await later();
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    owner.answer("Trust these files");
    expect(await result).toMatch(/the army ended while the question was open; nothing was accepted/);
    expect(state).toMatchObject({ accepted: [], opened: 0, sent: 0 });
  });

  it("shows the new hashes and asks again when a file changed while the question was open", async () => {
    const { state, respond } = office((hashes, live) => {
      if (hashes[1] === B) { live.rows = ROWS.map((row) => row.name === "agent.md" ? { ...row, hash: C } : row); throw new Error(STALE); }
      return { ok: true };
    });
    const { send, asks, logs } = await mod(respond, { answer: "Trust these files", ownOpen: true });
    expect(await send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(asks).toHaveLength(2);
    expect(logs).toEqual(expect.arrayContaining([
      "Shadow Army · trust · the files changed while the question was open; these are their new hashes", `Shadow Army · trust · changed · agent.md · ${"c".repeat(12)}`]));
    expect(state).toMatchObject({ accepted: [[A, B, ""], [A, C, ""]], opened: 1, sent: 1 });
  });

  it("stops and says why when the same card's accept is refused", async () => {
    const { state, respond } = office(() => { throw new Error("the trust record can't be written: EACCES"); });
    const { send, asks } = await mod(respond, { answer: "Trust these files", ownOpen: true });
    expect(await send(run)).toMatch(/Nothing started: nothing was accepted, the trust record can't be written: EACCES/);
    expect(asks).toHaveLength(1);
    expect(state).toMatchObject({ opened: 0, sent: 0 });
  });

  it("accepts a card for orchestratorDelegate.md, the fifth policy file ARM-7 names (C8)", async () => {
    const { state, respond } = office(undefined, [{ kind: "file", name: "orchestratorDelegate.md", state: "changed", hash: A }]);
    const { send } = await mod(respond, { answer: "Trust these files", ownOpen: true });
    expect(await send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(state).toMatchObject({ accepted: [[A]], opened: 1, sent: 1 });
  });

  it("answers a use whose card arrives after Not now with that answer, and asks no second time (C3)", async () => {
    const { state, respond } = office();
    const slow = deferred(), owner = deferred();
    let opens = 0;
    const { send, asks } = await mod((c) => c.action === "open" && ++opens === 2 ? slow.promise.then(() => respond(c)) : respond(c), { answer: owner.promise, ownOpen: true });
    const first = send(run), second = send(run);
    for (let i = 0; i < 10; i++) await later();
    expect(opens).toBe(2);
    expect(asks).toHaveLength(1);
    owner.answer("Not now");
    expect(await first).toMatch(/Nothing started: the army waits for you/);
    slow.answer("");
    expect(await second).toMatch(/Nothing started: the army waits for you/);
    expect(asks).toHaveLength(1);
    expect(state).toMatchObject({ accepted: [], opened: 0, sent: 0 });
  });

  it("keeps a delayed use's decline when a later owner's card is accepted before its reply (C3)", async () => {
    const { state, respond } = office();
    const slow = deferred(), owner = deferred();
    let opens = 0;
    const env: { answer: string | Promise<string>; ownOpen: boolean } = { answer: owner.promise, ownOpen: true };
    // The second use's reply is the card as it stood when the request reached the post office.
    const { send, asks } = await mod((c) => { if (c.action !== "open" || ++opens !== 2) return respond(c); const reply = respond(c); return slow.promise.then(() => reply); }, env);
    const first = send(run), second = send(run);
    for (let i = 0; i < 10; i++) await later();
    expect(asks).toHaveLength(1);
    owner.answer("Not now");
    expect(await first).toMatch(/Nothing started: the army waits for you/);
    env.answer = "Trust these files";
    expect(await send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(asks).toHaveLength(2);
    slow.answer("");
    expect(await second).toMatch(/Nothing started: the army waits for you/);
    expect(asks).toHaveLength(2);
    expect(state).toMatchObject({ opened: 1, sent: 1 });
  });

  it("posts nothing once Claude Code retires the army while a stale accept is handled (C9, HOST-2)", async () => {
    for (let hops = 0; hops < 20; hops++) {
      let retire = () => {};
      const { respond } = office((hashes, live) => {
        if (hashes[1] !== B) return { ok: true };
        live.rows = ROWS.map((row) => row.name === "agent.md" ? { ...row, hash: C } : row);
        env.refuseOn = "renew";
        let wait = Promise.resolve();
        for (let i = 0; i < hops; i++) wait = wait.then(() => {});
        void wait.then(() => retire());
        throw new Error(STALE);
      });
      const env: { answer: string; ownOpen: boolean; refuseOn?: string } = { answer: "Trust these files", ownOpen: true };
      const { send, commands, heartbeat, $ } = await mod(respond, env);
      retire = () => heartbeat()!.run();
      // The moment the army retires is the one its refusal line is logged; every post must come before it.
      let retired = -1;
      const log = $.ui.log;
      $.ui.log = (line: string) => { if (line.includes("refused the request")) retired = commands.length; return log(line); };
      expect(await send(run)).toMatch(/Nothing started|army ended/);
      expect(retired).toBeGreaterThan(0);
      expect(commands.length).toBe(retired);
    }
  });

  it("posts nothing more when Claude Code refuses the accept's fetch (C9, HOST-2)", async () => {
    const { state, respond } = office();
    const { send, asks, commands } = await mod(respond, { answer: "Trust these files", ownOpen: true, refuseOn: "trust" });
    expect(await send(run)).toMatch(/Nothing started/);
    expect(asks).toHaveLength(1);
    expect(commands.map((c) => c.action).slice(-1)).toEqual(["trust"]);
    expect(state).toMatchObject({ opened: 0, sent: 0 });
  });

  it("shows no card when the folder is trusted, and answers a card that meets the send", async () => {
    const quiet = office();
    quiet.state.trusted = true;
    const calm = await mod(quiet.respond, { ownOpen: true });
    expect(await calm.send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(calm.asks).toHaveLength(0);
    let changed = true;
    const late = await mod((c) => {
      if (c.action === "open") return { session: "tank-1" };
      if (c.action === "trust") { changed = false; return { ok: true }; }
      return changed ? { trust: { card: "c1", rows: ROWS.slice(0, 1) } } : { status: "completed", summary: "done" };
    }, { answer: "Trust these files", ownOpen: true });
    expect(await late.send(run)).toMatch(/Shadow Army · Tank · completed/);
    expect(late.asks).toHaveLength(1);
    expect(late.commands.filter((c) => c.action === "send")).toHaveLength(2);
  });
});

/** Every Cc and Cf character but newline and tab, read from this Node's own Unicode data, not from the module's table (M1-AC12). */
const CONTROL_AND_FORMAT: number[] = [];
for (let code = 0; code <= 0x10ffff; code++) {
  if (code !== 9 && code !== 10 && /^[\p{Cc}\p{Cf}]$/u.test(String.fromCodePoint(code))) CONTROL_AND_FORMAT.push(code);
}
const SEP = process.platform === "win32" ? "\\" : "/";
const ROOT = process.platform === "win32" ? "C:\\work\\repo" : "/repo";
const isAbsolutePath = (path: string) => process.platform === "win32" ? /^[A-Za-z]:\\/.test(path) : path.startsWith("/");
const OK = () => ({ status: "completed", summary: "ok" });

describe("the executables the preflight vets (HOST-2, CH-1, C1)", () => {
  it("runs both probes by absolute path and starts the relay with the same Node.js", async () => {
    const { send, probes, spawns } = await mod(OK);
    await send("claude-sonnet --claim a go");
    expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    expect(spawns[0].argv[0]).toBe(probes[0].argv[0]);
    for (const run of [...probes, ...spawns]) expect(isAbsolutePath(run.argv[0])).toBe(true);
  });

  it("skips empty, relative, repository, worktree and .shadow PATH entries, though each holds node and git", async () => {
    const dirs = [
      "", `relative${SEP}bin`, ROOT, [ROOT, "node_modules", ".bin"].join(SEP), [ROOT, ".shadow", "snap", "bin"].join(SEP),
      `${ROOT}-worktrees${SEP}x${SEP}bin`, BIN,
    ];
    const { send, probes, spawns } = await mod(OK, { cwd: ROOT, dirs });
    await send("claude-sonnet --claim a go");
    expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    expect(spawns[0].argv[0]).toBe(exeIn(BIN, "node"));
  });

  it("runs no probe at all when git is missing", async () => {
    const { send, probes, spawns } = await mod(OK, { tools: { git: "missing" } });
    expect(await send("claude-sonnet --claim a go")).toMatch(/^Shadow Army needs git 2\.34 or later on PATH; none was found$/);
    expect(probes).toEqual([]);
    expect(spawns).toEqual([]);
  });

  describe("canonical paths (C1)", () => {
    const where = (...parts: string[]) => parts.join(SEP);
    const ALIAS = process.platform === "win32" ? "C:\\links\\bin" : "/links/bin";
    const SAFE = process.platform === "win32" ? "C:\\safe\\bin" : "/safe/bin";
    const RELEASED = process.platform === "win32" ? "C:\\real\\bin" : "/real/bin";
    const launched = async (env: Env) => {
      const run = await mod(OK, { cwd: ROOT, ...env });
      const line = await run.send("claude-sonnet --claim a go");
      return { ...run, line };
    };

    it("refuses an entry that is an alias of a folder in the repository, though its own spelling is outside it", async () => {
      const { probes, spawns } = await launched({ dirs: [ALIAS, BIN], real: { [ALIAS]: where(ROOT, "bin") } });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
      expect(spawns[0].argv[0]).toBe(exeIn(BIN, "node"));
    });

    it("refuses an entry that is an alias of a worktree folder and of a snapshot", async () => {
      const { probes } = await launched({
        dirs: [ALIAS, SAFE, BIN], real: { [ALIAS]: where(`${ROOT}-worktrees`, "w1", "bin"), [SAFE]: where(ROOT, ".shadow", "snap", "bin") },
      });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    });

    it("refuses an executable that is itself an alias of one in the repository, in a folder outside it", async () => {
      const { probes } = await launched({ dirs: [SAFE, BIN], real: { [exeIn(SAFE, "node")]: exeIn(where(ROOT, "bin"), "node"), [exeIn(SAFE, "git")]: exeIn(where(ROOT, "bin"), "git") } });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    });

    it("compares against the repository's real path when the working folder is itself a link", async () => {
      const real = process.platform === "win32" ? "D:\\data\\repo" : "/data/repo";
      const { probes } = await launched({ dirs: [where(real, "bin"), BIN], real: { [ROOT]: real } });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    });

    it("drops an entry that does not resolve, though the executables are listed under it", async () => {
      const { probes } = await launched({ dirs: [ALIAS, BIN], unresolved: [ALIAS] });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    });

    it("drops an executable that does not resolve, and starts nothing when no entry has a resolvable one", async () => {
      const { probes, spawns, line } = await launched({ dirs: [BIN], unresolved: [exeIn(BIN, "node")] });
      expect(line).toMatch(/^Shadow Army needs Node\.js 22\.0 or later on PATH; none was found$/);
      expect(probes).toEqual([]);
      expect(spawns).toEqual([]);
    });

    it("matches a differently cased real path on Windows and macOS only", async () => {
      const upper = ROOT.toUpperCase();
      const { probes } = await launched({ dirs: [ALIAS, BIN], real: { [ALIAS]: where(upper, "bin") } });
      const refused = process.platform !== "linux";
      expect(probes[0]!.argv[0]).toBe(exeIn(refused ? BIN : ALIAS, "node"));
    });

    it("refuses an entry in the worktrees folder's real storage when that folder is itself a link (C1, review 18)", async () => {
      const store = process.platform === "win32" ? "E:\\store\\trees" : "/store/trees";
      const { probes } = await launched({ dirs: [where(store, "w1", "bin"), BIN], real: { [`${ROOT}-worktrees`]: store } });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
    });

    it("still starts when there is no worktrees folder", async () => {
      const { probes, spawns } = await launched({ unresolved: [`${ROOT}-worktrees`] });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
      expect(spawns).toHaveLength(1);
    });

    it.each([["the worktrees folder is there but leads nowhere", { dangling: [`${ROOT}-worktrees`] }], ["the working folder does not resolve", { unresolved: [ROOT] }]])(
      "starts nothing when %s", async (_case, env) => {
        const { probes, spawns, line } = await launched(env);
        expect(line).toMatch(/^Shadow Army: .+ does not resolve to a real path · nothing started$/);
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });

    it("probes and starts the relay with the resolved path, not the spelling found on PATH", async () => {
      const { probes, spawns } = await launched({
        dirs: [ALIAS], real: { [exeIn(ALIAS, "node")]: exeIn(RELEASED, "node"), [exeIn(ALIAS, "git")]: exeIn(RELEASED, "git") },
      });
      expect(probes.map((p) => p.argv[0])).toEqual([exeIn(RELEASED, "node"), exeIn(RELEASED, "git")]);
      expect(spawns[0].argv[0]).toBe(exeIn(RELEASED, "node"));
    });

    describe("the repository's whole layout, read from git's own files (C9, review 21)", () => {
      const fwd = (path: string) => path.replace(/\\/g, "/");
      const LINKED = process.platform === "win32" ? "D:\\elsewhere\\w9" : "/elsewhere/w9";
      const OTHER = process.platform === "win32" ? "E:\\other\\w2" : "/other/w2";
      const ADMIN = `${fwd(ROOT)}/.git/worktrees`;
      const linked = (files: Record<string, string | undefined> = {}): Env => ({
        cwd: LINKED, lists: { [ADMIN]: ["w9", "w2"] },
        files: {
          [`${LINKED}/.git`]: `gitdir: ${ADMIN}/w9\n`, [`${ADMIN}/w9/gitdir`]: `${fwd(LINKED)}/.git\n`, [`${ADMIN}/w9/commondir`]: "../..\n",
          // The mod reads the same file by the spelling git's registry gives it, with forward slashes.
          [`${fwd(LINKED)}/.git`]: `gitdir: ${ADMIN}/w9\n`,
          [`${ADMIN}/w2/gitdir`]: `${fwd(OTHER)}/.git\n`, [`${fwd(OTHER)}/.git`]: `gitdir: ${ADMIN}/w2\n`, ...files,
        },
      });

      /** The main checkout, with `w9` and `w2` registered as its worktrees. */
      const main = (files: Record<string, string | undefined> = {}): Env => ({ ...linked(files), cwd: ROOT });

      it("refuses entries in the main checkout, its worktrees folder and every registered worktree", async () => {
        const dirs = [where(ROOT, "bin"), where(`${ROOT}-worktrees`, "x", "bin"), where(LINKED, "bin"), where(OTHER, "bin"), BIN];
        const { probes, spawns } = await launched({ ...main(), dirs });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
        expect(spawns).toHaveLength(1);
      });

      it("starts from a linked worktree whose registry agrees, and bars it, the primary checkout and every registered worktree (C13)", async () => {
        const dirs = [where(LINKED, "bin"), where(ROOT, "bin"), where(`${ROOT}-worktrees`, "x", "bin"), where(OTHER, "bin"), BIN];
        const { probes, spawns } = await launched({ ...linked(), dirs });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
        expect(spawns).toHaveLength(1);
      });

      it.each<[string, Env]>([
        ["its admin folder's commondir cannot be read", linked({ [`${ADMIN}/w9/commondir`]: undefined })],
        ["its admin folder is not directly in the common folder's worktrees", linked({ [`${ADMIN}/w9/commondir`]: "../../../x/.git\n" })],
        ["its admin folder's gitdir cannot be read", linked({ [`${ADMIN}/w9/gitdir`]: undefined })],
        ["its admin folder's gitdir names another checkout", linked({ [`${ADMIN}/w9/gitdir`]: `${fwd(OTHER)}/.git\n` })],
        ["the registry does not list it", { ...linked(), lists: { [ADMIN]: ["w2"] } }],
        ["there is no registry to list", { ...linked(), lists: {} }],
        ["another registered worktree does not agree", linked({ [`${fwd(OTHER)}/.git`]: "nonsense\n" })],
        ["its admin config moves the work tree", linked({ [`${ADMIN}/w9/config.worktree`]: "[core]\n\tworktree = /primary\n" })],
      ])("starts nothing from a linked worktree when %s (C13)", async (_case, env) => {
        const { probes, spawns, line } = await launched({ ...env, dirs: [BIN] });
        expect(line).toMatch(/^Shadow Army: the git worktrees of .+ cannot be verified · nothing started$/);
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });

      // `git init --separate-git-dir <ROOT>/.git` gives ROOT's files, with the real primary checkout elsewhere and recorded nowhere in them.
      const HIDDEN = process.platform === "win32" ? "G:\\real\\primary" : "/real/primary";
      it.each<[string, () => Env]>([["a linked worktree", linked], ["the folder holding the git folder", () => main()]])(
        "never takes an executable from a primary checkout no record names, starting from %s (C9, review 45)", async (_case, env) => {
          const dirs = [where(HIDDEN, "bin"), where(`${HIDDEN}-worktrees`, "x", "bin"), BIN];
          const hidden = { [`${fwd(HIDDEN)}/.git`]: `gitdir: ${fwd(ROOT)}/.git\n` };
          const run = env();
          const { probes } = await launched({ ...run, files: { ...run.files, ...hidden }, dirs });
          expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
        });

      it("takes nothing at all when the drive or file system root is itself a checkout of this repository (C13)", async () => {
        const top = process.platform === "win32" ? "C:/.git" : "/.git";
        const { probes, spawns } = await launched({ ...linked({ [top]: `gitdir: ${fwd(ROOT)}/.git\n` }), dirs: [BIN] });
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });

      it.each<[string, Env]>([
        ["cannot be read",{ files: { [`${fwd(HIDDEN)}/.git`]: "nonsense\n" } }],
        ["leads nowhere", { dangling: [`${fwd(HIDDEN)}/.git`] }],
      ])("drops an executable under a folder whose .git %s (C13)", async (_case, broken) => {
        const run = linked(broken.files);
        const { probes } = await launched({ ...run, dangling: broken.dangling, dirs: [where(HIDDEN, "bin"), BIN] });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
      });

      it.each([
        ["a registered worktree's gitdir cannot be read", { [`${ADMIN}/w2/gitdir`]: undefined }],
        ["a registered worktree's checkout names another git folder (C9, review 24)", { [`${fwd(OTHER)}/.git`]: `gitdir: ${ADMIN}/w9\n` }],
        ["a registered worktree's checkout names no git folder (C9, review 24)", { [`${fwd(OTHER)}/.git`]: "nonsense\n" }],
      ])("starts nothing from the main checkout when %s", async (_case, files) => {
        const { probes, spawns, line } = await launched(main(files));
        expect(line).toMatch(/^Shadow Army: .+ · nothing started$/);
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });

      it("starts nothing from a linked checkout whose common git folder is separate from its primary checkout (C9, review 35)", async () => {
        const STORE = process.platform === "win32" ? "F:/meta/store.git" : "/meta/store.git";
        const { probes, spawns, line } = await launched({
          cwd: LINKED, lists: { [`${STORE}/worktrees`]: ["w9"] },
          files: { [`${LINKED}/.git`]: `gitdir: ${STORE}/worktrees/w9\n`, [`${STORE}/worktrees/w9/gitdir`]: `${fwd(LINKED)}/.git\n`, [`${STORE}/worktrees/w9/commondir`]: "../..\n" },
        });
        expect(line).toMatch(/^Shadow Army: .+ · nothing started$/);
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });

      it.each([
        ["from a linked checkout", () => linked({ [`${fwd(ROOT)}/.git/config`]: "[core]\n\tworktree = /primary\n" })],
        ["from the main checkout", (): Env => ({ files: { [`${fwd(ROOT)}/.git/config`]: "[core]\n\tbare = false\n\tworktree = /primary\n" } })],
        ["through an include", () => linked({ [`${fwd(ROOT)}/.git/config`]: "[include]\n\tpath = more\n" })],
      ])("starts nothing when the common git folder's config may move the primary checkout, %s (C9, review 35)", async (_case, env) => {
        const { probes, spawns, line } = await launched(env());
        expect(line).toMatch(/^Shadow Army: .+ · nothing started$/);
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });

      it("still bars a registered worktree whose checkout is gone, and starts (C9, review 24)", async () => {
        const dirs = [where(OTHER, "bin"), BIN];
        const { probes, spawns } = await launched({ ...main(), dirs, unresolved: [`${fwd(OTHER)}/.git`] });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
        expect(spawns).toHaveLength(1);
      });
    });

    describe("checkouts that git itself made (C13)", () => {
      const made: string[] = [];
      afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

      /** A repository with one commit and a worktree from `git worktree add`; `store` puts its git folder elsewhere (`--separate-git-dir`). */
      const repository = (store?: string) => {
        const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sa-c13-")));
        made.push(base);
        const [primary, added] = [join(base, "primary"), join(base, "added")];
        const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
        if (store) mkdirSync(join(base, store, ".."), { recursive: true });
        git("init", "-q", ...(store ? [`--separate-git-dir=${join(base, store)}`] : []), primary);
        git("-C", primary, "commit", "-q", "--allow-empty", "-m", "one");
        git("-C", primary, "worktree", "add", "-q", "--detach", added);
        return { base, primary, added };
      };
      /** The mod started in `cwd`, with the real file system under `base` and the fake one everywhere else. */
      const startedIn = async (base: string, cwd: string, dirs: string[]) => {
        const run = await mod(OK, { cwd, dirs });
        const fake = { ...run.$.fs };
        const real = (path: string) => path.replace(/\\/g, "/").startsWith(`${base.replace(/\\/g, "/")}/`) && !/[\\/](node|git)(\.exe)?$/.test(path);
        Object.assign(run.$.fs, {
          exists: async (path: string) => real(path) ? existsSync(path) : fake.exists(path),
          stat: async (path: string, options?: { resolve?: boolean }) => {
            if (!real(path)) return fake.stat(path, options);
            const found = statSync(path);
            return { kind: found.isDirectory() ? "directory" : "file", size: 0, mtimeMs: 0, isLink: false, ...(options?.resolve ? { realPath: realpathSync.native(path) } : {}) };
          },
          read: async (path: string) => real(path) ? readFileSync(path, "utf8") : fake.read(path),
          list: async (path: string) => real(path)
            ? readdirSync(path, { withFileTypes: true }).map((e) => ({ name: e.name, kind: e.isDirectory() ? "directory" : "file", size: 0, mtimeMs: 0, isLink: false }))
            : fake.list(path),
        });
        const line = await run.send("claude-sonnet --claim a go");
        return { ...run, line };
      };

      it("starts in a git worktree add checkout, taking nothing from it or its primary checkout", async () => {
        const { base, primary, added } = repository();
        const { probes, spawns } = await startedIn(base, added, [join(added, "bin"), join(primary, "bin"), BIN]);
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
        expect(spawns).toHaveLength(1);
      });

      it("starts nothing once that checkout's registry disagrees", async () => {
        const { base, primary, added } = repository();
        writeFileSync(join(primary, ".git", "worktrees", "added", "gitdir"), `${join(base, "elsewhere", ".git")}\n`);
        const { probes, line } = await startedIn(base, added, [BIN]);
        expect(line).toMatch(/cannot be verified · nothing started$/);
        expect(probes).toEqual([]);
      });

      it("takes nothing from the real primary checkout when the git folder sits in another folder (C9, review 45)", async () => {
        const { base, primary, added } = repository(join("decoy", ".git"));
        mkdirSync(join(primary, "bin"));
        const { probes, spawns } = await startedIn(base, added, [join(primary, "bin"), BIN]);
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
        expect(spawns).toHaveLength(1);
      });
    });

    describe("a SHADOW_ARMY_SNAPSHOTS root in Claude Code's settings (C10, review 24)", () => {
      const [MOVED, SET] = process.platform === "win32" ? ["F:\\snaps", "G:\\set"] : ["/snaps", "/set"];
      const snap = (root: string) => where(root, "repo-0a1b2c3d4e5f", "s1", "bin");

      it("refuses entries in a root set only in the settings", async () => {
        const { probes } = await launched({ dirs: [snap(SET), BIN], settingsEnv: { SHADOW_ARMY_SNAPSHOTS: SET } });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
      });

      it("refuses entries in both roots when the shell and the settings name different ones", async () => {
        const dirs = [snap(MOVED), snap(SET), BIN];
        const { probes } = await launched({ dirs, vars: { SHADOW_ARMY_SNAPSHOTS: MOVED }, settingsEnv: { SHADOW_ARMY_SNAPSHOTS: SET } });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
      });

      it("starts nothing when the settings' SHADOW_ARMY_SNAPSHOTS is relative", async () => {
        const { probes, spawns, line } = await launched({ settingsEnv: { SHADOW_ARMY_SNAPSHOTS: "snaps" } });
        expect(line).toMatch(/^Shadow Army: .+ · nothing started$/);
        expect(probes).toEqual([]);
        expect(spawns).toEqual([]);
      });
    });

    describe("snapshot roots outside the checkout (C10, review 21)", () => {
      const MOVED = process.platform === "win32" ? "F:\\snaps" : "/snaps";

      it("refuses entries in the default snapshot root and in the one SHADOW_ARMY_SNAPSHOTS names", async () => {
        const dirs = [where(HOME_, ".shadow-army", "snapshots", "repo-0a1b2c3d4e5f", "s1", "bin"), where(MOVED, "repo-0a1b2c3d4e5f", "s1", "bin"), BIN];
        const { probes } = await launched({ dirs, vars: { SHADOW_ARMY_SNAPSHOTS: MOVED } });
        expect(probes.map((p) => p.argv[0])).toEqual([exeIn(BIN, "node"), exeIn(BIN, "git")]);
      });

      it.each([["no home folder is known", { HOME: "", USERPROFILE: "" }], ["SHADOW_ARMY_SNAPSHOTS is relative", { SHADOW_ARMY_SNAPSHOTS: "snaps" }]])(
        "starts nothing when %s", async (_case, vars) => {
          const { probes, spawns, line } = await launched({ vars });
          expect(line).toMatch(/^Shadow Army: .+ · nothing started$/);
          expect(probes).toEqual([]);
          expect(spawns).toEqual([]);
        });
    });
  });
});

describe("what a version run must show (HOST-2, C2)", () => {
  it.each([["node", "Node\\.js 22\\.0", { node: 1 }, 1], ["git", "git 2\\.34", { git: 128 }, 128]])(
    "starts nothing when %s prints a supported version and then exits nonzero", async (_tool, needs, exits, code) => {
      const { send, spawns, logs } = await mod(OK, { exits });
      const line = new RegExp(`^Shadow Army needs ${needs} or later on PATH; .*${_tool}(?:\\.exe)? --version did not exit cleanly \\(exit code ${code}\\)$`);
      expect(await send("claude-sonnet --claim a go")).toMatch(line);
      expect(logs[0]).toMatch(line);
      expect(spawns).toEqual([]);
    });

  it.each([
    ["node", { node: "hello world" }], ["node", { node: "git version 2.43.0" }], ["git", { git: "v22.1.0" }], ["git", { git: "" }],
  ])("starts nothing when %s prints no version line of its own (%j)", async (tool, tools) => {
    const { send, spawns } = await mod(OK, { tools });
    expect(await send("claude-sonnet --claim a go")).toMatch(new RegExp(`${tool}(?:\\.exe)? --version did not print a version line$`));
    expect(spawns).toEqual([]);
  });
});

describe("the proxy sources (P-16, HOST-2, C3)", () => {
  const line = (name: string) => `Shadow Army: ${name} would send the army's commands through a proxy · add 127.0.0.1 to NO_PROXY · nothing started`;

  it("refuses when the shell's NO_PROXY lists the loopback address but the settings' does not", async () => {
    const { send, spawns } = await mod(OK, { vars: { HTTPS_PROXY: "http://p:8080", NO_PROXY: "127.0.0.1" }, settingsEnv: { NO_PROXY: "example.com" } });
    expect(await send("claude-sonnet --claim a go")).toBe(line("HTTPS_PROXY"));
    expect(spawns).toEqual([]);
  });

  it("refuses a proxy in the settings when the shell's NO_PROXY is the only bypass listed", async () => {
    const { send } = await mod(OK, { vars: { no_proxy: "*" }, settingsEnv: { HTTP_PROXY: "http://p:8080", no_proxy: "example.com" } });
    expect(await send("claude-sonnet --claim a go")).toBe(line("HTTP_PROXY"));
  });

  it("starts when every NO_PROXY value in both sources lists the loopback address", async () => {
    const { send, spawns } = await mod(OK, { vars: { HTTPS_PROXY: "http://p:8080", NO_PROXY: "*" }, settingsEnv: { no_proxy: "localhost,127.0.0.1" } });
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    expect(spawns).toHaveLength(1);
  });

  it.each([
    ["with a proxy set", { vars: { HTTPS_PROXY: "http://p:8080", NO_PROXY: "127.0.0.1" } }],
    ["with none set", {}],
  ])("reads the settings once %s", async (_name, env: Env) => {
    const settingsReads = { count: 0 };
    const { send } = await mod(OK, { ...env, settingsReads });
    await send("claude-sonnet --claim a go");
    expect(settingsReads.count).toBe(1);
  });
});

describe("a refused fetch and a failed one (PO-7, HOST-2, C4)", () => {
  it("treats a failed fetch after an answer as transport: the command fails, nothing is logged, and renewals go on", async () => {
    const { send, tick, attempted, every, logs, relaysEnded } = await mod(OK, { transport: "connect ECONNREFUSED 127.0.0.1:4321" });
    expect(await send("claude-sonnet --claim a go")).toContain("ECONNREFUSED");
    expect(logs).toEqual([]);
    await tick(); await tick();
    expect(attempted.filter((c) => c.action === "renew")).toHaveLength(2);
    expect(every.every((t) => !t.cancelled)).toBe(true);
    expect(relaysEnded).toEqual([]);
  });

  it("stops at the host's policy words even after an answer, with one line, and leaves the relay to the lease", async () => {
    const { send, every, logs, relaysEnded, attempted } = await mod(OK, { transport: "your organization's policy doesn't allow web fetch" });
    await send("claude-sonnet --claim a go");
    expect(logs).toEqual(["Shadow Army can't reach its post office: Claude Code refused the request (your organization's policy doesn't allow web fetch)"]);
    expect(every.every((t) => t.cancelled)).toBe(true);
    expect(relaysEnded).toEqual([]);
    expect(attempted.length).toBe(2);
  });

  it("sends nothing more and does not return the relay after a refusal before any answer", async () => {
    const { $, handlers, send, attempted, every, logs, relaysEnded } = await mod(() => ({}), { refuse: "your organization's policy doesn't allow web fetch" });
    await send("claude-sonnet --claim a go");
    expect(logs).toHaveLength(1);
    expect(relaysEnded).toEqual([]);
    expect(every.every((t) => t.cancelled)).toBe(true);
    await handlers["session.end"]!($, { sessionId: "session-1", reason: "logout" }, async () => undefined);
    expect(attempted).toEqual([{ action: "army" }]);
  });
});

describe("a start that stalls (HOST-2, PO-7, C5)", () => {
  it("holds the next use until the relay ends on its own, never killing it, and logs the line after it", async () => {
    let close!: () => void;
    const env: Env = { silent: true, ends: new Promise<void>((done) => { close = done; }) };
    const { send, after, order, logs, spawns, relaysEnded } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    await flush();
    env.silent = false;
    env.ends = undefined;
    const second = send("claude-sonnet --claim a go");
    await flush();
    expect(spawns).toHaveLength(1);
    expect(logs).toEqual([]);
    close();
    expect(await second).toContain("Tank");
    await first;
    expect(order).toEqual(["relay started", "relay ended on its own", "relay started"]);
    expect(relaysEnded).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/step: waiting for its ready event · relay saw its post office exit \(exit code 0\)$/);
  });

  it("never takes the 30 s timer as the relay's end: a relay that never ends keeps every next start refused", async () => {
    const env: Env = { silent: true };
    const { send, after, logs, spawns, relaysEnded } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    await flush();
    expect(logs).toEqual([]);
    after.find((t) => t.ms === 30_000)!.run();
    await first;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/step: waiting for its ready event · relay has not ended in 30 s; the army won't start again until it does$/);
    env.silent = false;
    for (let i = 0; i < 2; i++) {
      expect(await send("claude-sonnet --claim a go")).toMatch(/won't start the army: the last relay has not ended in 30 s \(step: waiting for its ready event\), so its post office may still be running/);
    }
    expect(spawns).toHaveLength(1);
    expect(relaysEnded).toEqual([]);
  });

  it("lets the next use start once a late relay ends on its own", async () => {
    let close!: () => void;
    const env: Env = { silent: true, ends: new Promise<void>((done) => { close = done; }) };
    const { send, after, spawns } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    await flush();
    after.find((t) => t.ms === 30_000)!.run();
    await first;
    env.silent = false;
    env.ends = undefined;
    expect(await send("claude-sonnet --claim a go")).toMatch(/won't start the army/);
    close();
    await flush();
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    expect(spawns).toHaveLength(2);
  });

  it("refuses every next start when the relay's stream fails before it closes its post office", async () => {
    let broke!: (error: Error) => void;
    const env: Env = { silent: true, ends: new Promise<void>((_done, failed) => { broke = failed; }) };
    const { send, after, logs, spawns } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    broke(new Error("stream broke"));
    await first;
    expect(logs[0]).toMatch(/step: waiting for its ready event · relay failed before it could close its post office; the army won't start again$/);
    env.silent = false;
    env.ends = undefined;
    expect(await send("claude-sonnet --claim a go")).toMatch(/the last relay failed before it could close its post office \(step: waiting for its ready event\)/);
    expect(spawns).toHaveLength(1);
  });

  it("takes a relay that ends normally without reporting its post office's exit as unconfirmed, and refuses every retry (C5, review 28)", async () => {
    let close!: () => void;
    const env: Env = { silent: true, office: "none", result: { code: 0, signal: null }, ends: new Promise<void>((done) => { close = done; }) };
    const { send, after, logs, spawns } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    close();
    await first;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/· relay ended \(exit code 0\) without confirming that its post office closed; the army won't start again$/);
    expect(logs[0]).not.toMatch(/saw its post office exit|after closing/);
    env.silent = false;
    env.ends = undefined;
    for (let i = 0; i < 2; i++) expect(await send("claude-sonnet --claim a go")).toMatch(/the last relay ended \(exit code 0\) without confirming that its post office closed/);
    expect(spawns).toHaveLength(1);
  });

  it("lets a retry start after a session end during the stall once the relay reports its post office's exit", async () => {
    let close!: () => void;
    const env: Env = { silent: true, office: { code: null, signal: "SIGTERM" }, ends: new Promise<void>((done) => { close = done; }) };
    const { $, handlers, send, after, logs, spawns } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 60_000)!.run();
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    env.silent = false;
    env.ends = undefined;
    const retry = send("claude-sonnet --claim a go");
    await flush();
    expect(spawns).toHaveLength(1);
    close();
    await first;
    expect(logs[0]).toMatch(/relay saw its post office exit \(signal SIGTERM\)$/);
    expect(await retry).toContain("Tank");
    expect(spawns).toHaveLength(2);
  });
});

describe("a relay that ends or breaks outside a stall (PO-7, C5, review 28)", () => {
  it("refuses every retry when a released relay ends normally without reporting its post office's exit, and logs no close", async () => {
    let close!: () => void;
    const env: Env = { office: "none", ends: new Promise<void>((done) => { close = done; }) };
    const { $, handlers, send, logs, spawns } = await mod(OK, env);
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    close();
    await flush();
    env.ends = undefined;
    for (let i = 0; i < 2; i++) expect(await send("claude-sonnet --claim a go")).toMatch(/won't start the army: the last relay ended \(exit code 0\) without confirming that its post office closed/);
    expect(spawns).toHaveLength(1);
    expect(logs.join("\n")).not.toMatch(/closed its post office|saw its post office exit/);
  });

  it("starts the retry after a released relay reports its post office's exit", async () => {
    let close!: () => void;
    const env: Env = { ends: new Promise<void>((done) => { close = done; }) };
    const { $, handlers, send, spawns } = await mod(OK, env);
    await send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    close();
    await flush();
    env.ends = undefined;
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    expect(spawns).toHaveLength(2);
  });

  it("refuses every retry when a chunk is read but its event is malformed, though the relay's return then succeeds (C5, review 35)", async () => {
    let close!: () => void;
    const env: Env = { office: "garbled", ends: new Promise<void>((done) => { close = done; }) };
    const { send, spawns } = await mod(OK, env);
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    close();
    await flush();
    env.ends = undefined;
    env.office = undefined;
    for (let i = 0; i < 2; i++) expect(await send("claude-sonnet --claim a go")).toMatch(/won't start the army: the last relay failed before it could close its post office/);
    expect(spawns).toHaveLength(1);
  });

  it("holds the next start behind a stream that dies before the stall deadline, then refuses it and every retry", async () => {
    let broke!: (error: Error) => void;
    let open!: () => void;
    const env: Env = { silent: true, gate: new Promise<void>((done) => { open = done; }), ends: new Promise<void>((_done, failed) => { broke = failed; }) };
    const { send, after, logs, spawns } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    broke(new Error("stream broke"));
    expect(await first).toMatch(/stream broke/);
    expect(after.find((t) => t.ms === 60_000)!.cancelled).toBe(true);
    env.silent = false;
    env.ends = undefined;
    let settled = false;
    const next = send("claude-sonnet --claim a go").finally(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    expect(spawns).toHaveLength(1);
    open();
    expect(await next).toMatch(/the last relay failed before it could close its post office/);
    expect(await send("claude-sonnet --claim a go")).toMatch(/the last relay failed before it could close its post office/);
    expect(spawns).toHaveLength(1);
    expect(logs).toHaveLength(1);
  });

  it("keeps refusing after a stream failure when the relay's cleanup times out and its end then arrives late (C5, review 45)", async () => {
    let broke!: (error: Error) => void;
    let open!: () => void;
    const env: Env = { silent: true, gate: new Promise<void>((done) => { open = done; }), ends: new Promise<void>((_done, failed) => { broke = failed; }) };
    const { send, after, spawns } = await mod(OK, env);
    const first = send("claude-sonnet --claim a go");
    await flush();
    broke(new Error("stream broke"));
    expect(await first).toMatch(/stream broke/);
    env.silent = false;
    env.ends = undefined;
    const next = send("claude-sonnet --claim a go");
    await flush();
    after.find((t) => t.ms === 30_000 && !t.cancelled)!.run();
    expect(await next).toMatch(/won't start the army: the last relay failed before it could close its post office/);
    open();
    await flush();
    for (let i = 0; i < 2; i++) expect(await send("claude-sonnet --claim a go")).toMatch(/the last relay failed before it could close its post office/);
    expect(spawns).toHaveLength(1);
  });
});

describe("the acceptance scenarios (M1-AC1, M1-AC12, C6)", () => {
  it("cancels the 60 s deadline when ready arrives in time, and the army stays usable", async () => {
    let ready!: () => void;
    const { send, after, logs, spawns, every } = await mod(OK, { late: new Promise<void>((done) => { ready = done; }) });
    const first = send("claude-sonnet --claim a go");
    await flush();
    expect(after.find((t) => t.ms === 60_000)!.cancelled).toBe(false);
    ready();
    expect(await first).toContain("Tank");
    expect(after.find((t) => t.ms === 60_000)!.cancelled).toBe(true);
    expect(await send("claude-sonnet --claim a go")).toContain("Tank");
    expect(spawns).toHaveLength(1);
    expect(logs).toEqual([]);
    expect(every.some((t) => !t.cancelled)).toBe(true);
  });

  it("shows every Cc and Cf character of the Unicode data but newline and tab as a placeholder on the summary card", async () => {
    expect(CONTROL_AND_FORMAT.length).toBeGreaterThan(150);
    const hostile = `a${String.fromCodePoint(...CONTROL_AND_FORMAT)}b\tc\nd`;
    const { send } = await mod(() => turn(hostile, { apply: { applied: true, files: [{ change: "A", path: `x${String.fromCodePoint(...CONTROL_AND_FORMAT)}.ts` }] } }));
    const row = await send("claude-sonnet --claim src/** go");
    for (const code of CONTROL_AND_FORMAT) expect(row).toContain(`\\u{${code.toString(16)}}`);
    expect(row).toContain("b\tc\nd");
    expect(row.replace(/[\n\t]/g, "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  it("shows every one of them in a refusal's words, in the log and in the command's row", async () => {
    const { send, logs } = await mod(() => ({}), { refuse: `no ${String.fromCodePoint(...CONTROL_AND_FORMAT)} web` });
    const row = await send("claude-sonnet --claim a go");
    for (const text of [row, logs[0]!]) {
      for (const code of CONTROL_AND_FORMAT) expect(text).toContain(`\\u{${code.toString(16)}}`);
      expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    }
  });
});

describe("the sweep after a dead post office (PO-16, M1b-21)", () => {
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((done) => setTimeout(done, 0)); };
  const CLOSED = `${JSON.stringify({ type: "closed", data: { retained: true } })}\n`;
  const report = (ended: number, left = 0, unhandled = 0) => `${JSON.stringify({ running: 0, swept: 1, ended: Array.from({ length: ended }, (_, pid) => ({ pid })), left: Array.from({ length: left }, (_, pid) => ({ pid })), unhandled })}\n`;
  const died = async (env: Parameters<typeof mod>[1]) => {
    const m = await mod(() => ({ status: "completed" }), env);
    await m.send("claude-sonnet --claim a go");
    m.endRelay();
    await settle();
    return m;
  };
  const shadowLines = (logs: string[]) => logs.filter((line) => /Shadow Army|post office/.test(line));

  it("runs the sweep once for the same folder when the output ends with no shutdown event, and writes one line", async () => {
    const { sweeps, logs } = await died({ cwd: "/repo", sweep: { out: report(3), code: 0 } });
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]).toMatchObject({ argv: ["node", "sweepMain.js", "/repo"], cwd: "/repo" });
    expect(shadowLines(logs)).toEqual([expect.stringMatching(/stopped unexpectedly; the sweep ended 3 processes it left$/)]);
  });

  it("launches nothing by default until #128's vetted Node path and #132's safe cleanup land, and says so in one line (C1, C2)", async () => {
    const { sweeps, logs } = await died({ sweep: "off" });
    expect(sweeps).toHaveLength(0);
    expect(shadowLines(logs)).toEqual([expect.stringMatching(/stopped unexpectedly; the sweep is off in this build, so nothing was ended; what it left is unknown$/)]);
  });

  it("treats a relay that ends before its office was ready, such as a lock refusal, as a refused start, not a crash (C3)", async () => {
    const { send, sweeps, logs } = await mod(() => ({ status: "completed" }), { startRefusal: "another owner holds the folder lock\n", sweep: { out: report(1), code: 0 } });
    expect(await send("claude-sonnet --claim a go")).toMatch(/post office relay ended: another owner holds the folder lock/);
    await new Promise((done) => setTimeout(done, 0));
    expect(sweeps).toHaveLength(0);
    expect(logs.some((line) => /stopped unexpectedly/.test(line))).toBe(false);
  });

  it("decides by the office's own closed event: none after a release request still sweeps, one without a release does not", async () => {
    const released = await mod(() => ({ status: "completed" }), { sweep: { out: report(1), code: 0 } });
    await released.send("claude-sonnet --claim a go");
    await released.handlers["session.end"]!(released.$, { sessionId: "session-1" }, async () => undefined);
    released.endRelay();
    await settle();
    expect(released.sweeps).toHaveLength(1);
    const elsewhere = await died({ tail: CLOSED });
    expect(elsewhere.sweeps).toHaveLength(0);
    expect(elsewhere.logs.some((line) => /stopped unexpectedly/.test(line))).toBe(false);
  });

  it("does not sweep after a clean shutdown that delivers the closed event", async () => {
    const { $, handlers, send, endRelay, sweeps, logs } = await mod(() => ({ status: "completed" }), { tail: CLOSED });
    await send("claude-sonnet --claim a go");
    await handlers["session.end"]!($, { sessionId: "session-1" }, async () => undefined);
    endRelay();
    await settle();
    expect(sweeps).toHaveLength(0);
    expect(logs.some((line) => /stopped unexpectedly/.test(line))).toBe(false);
  });

  it("still sweeps, with one line, when the output ends mid-event", async () => {
    const { sweeps, logs } = await died({ tail: '{"type":"tur', sweep: { out: report(0), code: 0 } });
    expect(sweeps).toHaveLength(1);
    expect(shadowLines(logs)).toEqual([expect.stringMatching(/stopped unexpectedly mid-event; the sweep found nothing it left running/)]);
  });

  it("reports what is still running on exit 1, and an unfinished run on a signal, each as one line", async () => {
    const left = await died({ sweep: { out: report(2, 1, 1), code: 1 } });
    expect(shadowLines(left.logs)).toEqual([expect.stringMatching(/the sweep ended 2 processes it left; 1 process is still running; 1 record could not be handled$/)]);
    const signalled = await died({ sweep: { out: report(2), code: null } });
    expect(shadowLines(signalled.logs)).toEqual([expect.stringMatching(/the sweep was stopped before it finished; what it left is unknown$/)]);
  });

  it("says the sweep ended nothing, not that nothing runs, when it ended none and some are still running (C4)", async () => {
    const { logs } = await died({ sweep: { out: report(0, 2), code: 1 } });
    expect(shadowLines(logs)).toEqual([expect.stringMatching(/stopped unexpectedly; the sweep ended nothing; 2 processes are still running$/)]);
  });

  it("folds a multiline relay diagnostic and sweep error onto the one transcript line (C4)", async () => {
    const { logs } = await died({ stderr: "panic: lost\n  at office\r\n  at main\n", sweep: { out: `${JSON.stringify({ error: "no tree\nops here" })}\n`, code: 2 } });
    expect(shadowLines(logs)).toHaveLength(1);
    expect(shadowLines(logs)[0]).not.toMatch(/[\r\n]/);
    expect(shadowLines(logs)[0]).toMatch(/\(no tree ops here\) · panic: lost at office at main$/);
  });

  it("says plainly that this system can't end the trees on exit 2, and does not crash", async () => {
    const { logs } = await died({ sweep: { out: `${JSON.stringify({ error: "no containment operations on darwin" })}\n`, code: 2 } });
    expect(shadowLines(logs)).toEqual([expect.stringMatching(/this system can't end what it left \(no containment operations on darwin\)/)]);
  });

  it("gives one line for a report that is not JSON, and for a sweep that cannot start", async () => {
    const bad = await died({ sweep: { out: "not json\n", code: 0 } });
    expect(shadowLines(bad.logs)).toEqual([expect.stringMatching(/sweep's report could not be read/)]);
    const broken = await died({ sweep: "throw" });
    expect(shadowLines(broken.logs)).toEqual([expect.stringMatching(/the sweep failed: spawn failed/)]);
  });

  it("retires the dead army before the sweep, holds a restart until the sweep settles, and settles a sweep that never answers", async () => {
    const m = await died({ sweep: "hang" });
    expect(m.every.every((t) => t.cancelled)).toBe(true);
    const next = m.send("claude-sonnet --claim a again");
    await settle();
    expect(m.spawns).toHaveLength(1);
    m.after.filter((t) => t.ms === 30_000 && !t.cancelled).forEach((t) => t.run());
    await settle();
    expect(m.sweepsStopped).toHaveLength(1);
    expect(shadowLines(m.logs)).toEqual([expect.stringMatching(/the sweep gave no answer in 30 s and was stopped; what it left is unknown$/)]);
    expect(m.spawns).toHaveLength(2);
    m.endRelay();
    await next.catch(() => undefined);
  });

  /** A sweep that never answers, past both deadlines: the 30 s answer and the 10 s stop. */
  const timedOut = async (sweep: "hang-reject" | "hang-stall" | "hang-echo") => {
    const m = await died({ sweep });
    m.after.filter((t) => t.ms === 30_000 && !t.cancelled).forEach((t) => t.run());
    await settle();
    m.after.filter((t) => t.ms === 10_000 && !t.cancelled).forEach((t) => t.run());
    await settle();
    expect(m.sweepsStopped).toHaveLength(1);
    return m;
  };

  it("fails a restart explicitly while a timed-out sweep's stop and exit are both unknown (C5)", async () => {
    for (const [sweep, words] of [["hang-reject", /its stop failed/], ["hang-stall", /its stop was not confirmed in 10 s/],
      ["hang-echo", /its stop was not confirmed/]] as const) {
      const m = await timedOut(sweep);
      expect(shadowLines(m.logs)).toEqual([expect.stringMatching(words)]);
      expect(await m.send("claude-sonnet --claim a again")).toMatch(/won't restart the army/);
      // An exit the read reports without a code or a signal is not evidence either.
      m.exitSweep({ code: null, signal: null });
      await settle();
      expect(await m.send("claude-sonnet --claim a again")).toMatch(/won't restart the army/);
      expect(m.spawns).toHaveLength(1);
    }
  });

  it("lifts the restart barrier once the read confirms the sweep exited after a rejected or pending stop (C5)", async () => {
    for (const sweep of ["hang-reject", "hang-stall"] as const) {
      const m = await timedOut(sweep);
      expect(await m.send("claude-sonnet --claim a again")).toMatch(/won't restart the army/);
      m.exitSweep({ code: 1, signal: null });
      await settle();
      const next = m.send("claude-sonnet --claim a again");
      await settle();
      expect(m.spawns).toHaveLength(2);
      m.endRelay();
      await next.catch(() => undefined);
    }
  });

  it("keeps the restart barrier when a launched sweep's read rejects or ends without an exit code or signal (C7)", async () => {
    for (const [sweep, words] of [["read-reject", /the sweep's output could not be read \(pipe broke\) and its stop was not confirmed/],
      ["read-empty", /the sweep ended without an exit code or signal and its stop was not confirmed/]] as const) {
      const m = await died({ sweep });
      expect(m.sweepsStopped).toHaveLength(1);
      expect(shadowLines(m.logs)).toEqual([expect.stringMatching(words)]);
      expect(await m.send("claude-sonnet --claim a again")).toMatch(/won't restart the army/);
      expect(m.spawns).toHaveLength(1);
    }
  });

  it("allows a restart after a confirmed launch failure, which started no sweep (C7)", async () => {
    const m = await died({ sweep: "throw" });
    expect(shadowLines(m.logs)).toEqual([expect.stringMatching(/the sweep failed: spawn failed/)]);
    const next = m.send("claude-sonnet --claim a again");
    await settle();
    expect(m.spawns).toHaveLength(2);
    m.endRelay();
    await next.catch(() => undefined);
  });

  it("lifts the restart barrier at once on a terminal exit from the stop (C5)", async () => {
    const m = await died({ sweep: "hang" });
    m.after.filter((t) => t.ms === 30_000 && !t.cancelled).forEach((t) => t.run());
    await settle();
    expect(m.after.filter((t) => t.ms === 10_000 && !t.cancelled)).toEqual([]);
    expect(shadowLines(m.logs)).toEqual([expect.stringMatching(/and was stopped; what it left is unknown$/)]);
    const next = m.send("claude-sonnet --claim a again");
    await settle();
    expect(m.spawns).toHaveLength(2);
    m.endRelay();
    await next.catch(() => undefined);
  });
});
