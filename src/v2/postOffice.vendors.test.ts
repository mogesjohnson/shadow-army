// M2-AC12 (the grok half of the first bullet, and the third bullet; the agy parts wait on S-13) and CH-3, CH-4: codex and grok soldiers run through the post office, in the snapshot a
// soldier without claims gets, with each vendor's own flags for its autonomy and a write in the snapshot reported (WSP-11, ARM-6).
// Both CLIs are fakes on in-memory streams, shaped like the frames codex.test.ts and grok.test.ts use; nothing here runs a real
// codex or grok. grok: untested (no subscription), so its fake is the only evidence for it.
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRoster } from "../core/roster.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { ChannelOptions } from "./channel.js";
import { CodexChannel } from "./codex.js";
import { credential } from "./fixture-main.testutil.js";
import { GrokChannel } from "./grok.js";
import { PostOffice, TrustNeeded, type OfficeEvent } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";
import * as managedProcesses from "./processTree.js";

useOfficeHooks();
const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

type Frame = Record<string, any>;
const THREAD = "01a24852-b536-7a52-8109-8f4b03de8412";
const SESSION = "01a183c7-5b2e-7c30-ac1e-13815a77a3eb";
const real = managedProcesses.spawnManagedProcess;
/** CH-9: when set, the fake codex refuses `thread/resume` the way codex does for a thread it no longer has. */
let refuseResume = false;
afterEach(() => { refuseResume = false; });

/**
 * One fake app-server or ACP agent per spawn; `onTurn` runs inside each turn with the folder the CLI was started in and the
 * turn's own emitter. A codex turn it answers "hold" for stays open until codex's `turn/interrupt` or the process's end.
 */
function fakeVendors(onTurn: (cwd: string, turn: { id: string; emit: (frame: Frame) => void }) => void | "hold" = () => {}) {
  const spawned: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv | undefined; exit: () => void; sent: Frame[] }> = [];
  vi.spyOn(managedProcesses, "spawnManagedProcess").mockImplementation(async (options) => {
    const args = options.args ?? [];
    const codex = args.includes("app-server");
    if (!codex && !args.includes("stdio")) return real(options);
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const sent: Frame[] = [];
    const emit = (frame: Frame) => stdout.write(`${JSON.stringify(codex ? frame : { jsonrpc: "2.0", ...frame })}\n`);
    let turns = 0, buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        sent.push(frame);
        if (codex) {
          if (frame.method === "initialize") emit({ id: frame.id, result: { userAgent: "shadow_army/0.172.0 (Windows 10.0.26300; x86_64)", platformOs: "windows" } });
          if (frame.method === "thread/start") emit({ id: frame.id, result: { thread: { id: THREAD, cliVersion: "0.172.0", status: { type: "idle" } }, model: frame.params.model } });
          if (frame.method === "thread/resume" && refuseResume) emit({ id: frame.id, error: { code: -32600, message: `no rollout found for thread id ${frame.params.threadId}` } });
          else if (frame.method === "thread/resume") emit({ id: frame.id, result: { thread: { id: frame.params.threadId, cliVersion: "0.172.0", status: { type: "idle" } }, model: frame.params.model } });
          if (frame.method === "turn/start") {
            const turn = `turn-${++turns}`;
            emit({ id: frame.id, result: { turn: { id: turn, items: [], status: "inProgress", error: null } } });
            if (onTurn(options.cwd!, { id: turn, emit }) === "hold") continue;
            emit({ method: "item/completed", params: { threadId: THREAD, turnId: turn, item: { type: "agentMessage", id: `msg-${turns}`, text: "codex done" } } });
            emit({ method: "turn/completed", params: { threadId: THREAD, turn: { id: turn, items: [], status: "completed", error: null } } });
          }
          if (frame.method === "turn/interrupt") {
            emit({ id: frame.id, result: {} });
            emit({ method: "turn/completed", params: { threadId: THREAD, turn: { id: frame.params.turnId, items: [], status: "interrupted", error: null } } });
          }
        } else {
          if (frame.method === "initialize") emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [], _meta: { agentVersion: "1.0.70" } } });
          if (frame.method === "session/new") emit({ id: frame.id, result: { sessionId: SESSION, models: null, configOptions: [{ id: "model", currentValue: "grok-test" }] } });
          if (frame.method === "session/load") emit({ id: frame.id, result: { models: null, configOptions: [{ id: "model", currentValue: "grok-test" }] } });
          if (frame.method === "session/set_config_option") emit({ id: frame.id, result: {} });
          if (frame.method === "session/prompt") {
            onTurn(options.cwd!, { id: String(frame.id), emit });
            emit({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grok done" } } } });
            emit({ id: frame.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    let exit!: (value: { code: number | null; signal: null }) => void;
    const record = { args, cwd: options.cwd!, env: options.env, sent, exit: () => { stdout.end(); stderr.end(); exit({ code: 1, signal: null }); } };
    spawned.push(record);
    return { pid: 1, stdin, stdout, stderr, exited: new Promise((resolve) => { exit = resolve; }), close: async () => { stdout.end(); stderr.end(); exit({ code: 0, signal: null }); }, droppedPath: [] } as never;
  });
  return spawned;
}

/** The trusted office over a roster, with codex and grok channels that find their CLI at this process's own executable. */
async function office(soldiers: Parameters<typeof makeRoster>[0], extra: Partial<Parameters<typeof PostOffice.create>[0]> = {}) {
  vi.stubEnv("SHADOW_POLICY", undefined);
  const repo = makeRepo(); repos.push(repo);
  const events: OfficeEvent[] = [];
  const launched: Array<ChannelOptions> = [];
  const home = await mkdtemp(join(homedir(), ".sa-test-vendors-home-")); homes.push(home);
  const command = { file: process.execPath };
  const made = await PostOffice.create({ cwd: repo.dir, credential, roster: makeRoster(soldiers), trustHome: home, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event),
    codexFactory: (options) => { launched.push(options); return new CodexChannel({ ...options, command }); },
    grokFactory: (options) => { launched.push(options); return new GrokChannel({ ...options, command }); }, ...extra });
  offices.push(made);
  const shown = await made.armyTrusted().then(() => undefined, (error: unknown) => error);
  if (shown instanceof TrustNeeded) await made.trust(shown.answer.trust.card, shown.answer.trust.rows.flatMap((row) => row.kind === "file" ? [row.hash] : []));
  else if (shown) throw shown;
  const of = (type: string, soldier?: string) => events.filter((event) => event.type === type && (soldier === undefined || event.soldier === soldier));
  return { office: made, repo, events, launched, of };
}

const SOLDIERS = {
  cody: { cli: "codex", model: "gpt-test", roles: ["build", "review"], write: true, autonomy: "auto" },
  gro: { cli: "grok", model: "grok-test", roles: ["build", "review"], write: true, autonomy: "supervised" },
  gala: { cli: "agy", model: "gemini-test", roles: ["research", "test"], write: false },
} as const satisfies Parameters<typeof makeRoster>[0];
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500; tries++) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error("expected state not reached");
}

describe("codex and grok soldiers through the post office (CH-3, CH-4)", () => {
  it("opens a codex soldier through its app-server in a snapshot, with codex's own flags for its autonomy and the standing instructions appended", async () => {
    const spawned = fakeVendors();
    const t = await office(SOLDIERS);
    const opened = await t.office.open("cody");
    expect(opened.cwd).not.toBe(t.repo.dir);
    const reply = await t.office.send("cody", "hello");
    expect(reply).toMatchObject({ status: "completed", text: "codex done" });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args.at(-1)).toBe("app-server");
    expect(spawned[0]!.cwd).toBe(opened.cwd);
    // `auto`: codex's own workspace-write sandbox with its automatic review, nothing of ours added or taken away.
    expect(spawned[0]!.sent.find((frame) => frame.method === "thread/start")!.params).toMatchObject({ cwd: opened.cwd, model: "gpt-test", sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review", developerInstructions: expect.stringContaining("cody") });
    expect(t.launched[0]).toMatchObject({ autonomy: "auto", model: "gpt-test" });
  }, 60_000);

  it("opens a grok soldier through `grok agent stdio` with the flags before `agent`, and the rules in the session's own field", async () => {
    const spawned = fakeVendors();
    const t = await office(SOLDIERS);
    const opened = await t.office.open("gro");
    expect(await t.office.send("gro", "hello")).toMatchObject({ status: "completed", text: "grok done" });
    expect(spawned[0]!.args).toEqual(["--permission-mode", "plan", "agent", "--no-leader", "stdio"]);
    expect(spawned[0]!.cwd).toBe(opened.cwd);
    expect(spawned[0]!.sent.find((frame) => frame.method === "session/new")!.params).toMatchObject({ cwd: opened.cwd, _meta: { rules: expect.stringContaining("gro") } });
  }, 60_000);

  it("refuses an agy soldier, naming why, and starts no process (S-13)", async () => {
    const spawned = fakeVendors();
    const t = await office(SOLDIERS);
    await expect(t.office.open("gala")).rejects.toThrow("gala: agy has no live channel yet (its adapter is on hold behind S-13)");
    expect(spawned).toHaveLength(0);
    expect(t.launched).toHaveLength(0);
  });

  it("gives codex and grok processes an environment without SHADOW_POLICY, in any case, on a start and a restart (ARM-9)", async () => {
    const spawned = fakeVendors();
    const t = await office(SOLDIERS);
    vi.stubEnv("SHADOW_POLICY", "{\"secret\":true}"); vi.stubEnv("shadow_policy", "{\"secret\":true}");
    await t.office.open("cody"); await t.office.open("gro");
    spawned[0]!.exit();
    await until(() => spawned.length === 3);
    expect(spawned.map((one) => Object.keys(one.env ?? { none: 1 }).filter((name) => name.toUpperCase() === "SHADOW_POLICY"))).toEqual([[], [], []]);
    expect(spawned.every((one) => one.env !== undefined)).toBe(true);
  }, 60_000);

  it("lists claude, codex and grok soldiers as supported and agy as not", async () => {
    fakeVendors();
    const t = await office(SOLDIERS);
    expect((t.office.army() as Array<{ key: string; supported: boolean }>).map((s) => [s.key, s.supported])).toEqual([["cody", true], ["gro", true], ["gala", false]]);
  });

  // CH-9 (review 280 C3): the restart resumes the conversation by its native id, in the snapshot it ran in, with its instructions.
  it.each([
    ["cody", "thread/resume", { threadId: THREAD }],
    ["gro", "session/load", { sessionId: SESSION }],
  ] as const)("restarts %s whose process died by resuming its conversation with %s, in the same snapshot", async (key, method, id) => {
    const spawned = fakeVendors();
    const t = await office(SOLDIERS);
    const first = await t.office.open(key);
    await t.office.send(key, "hello");
    spawned[0]!.exit();
    await until(() => spawned.length === 2 || t.of("down", key).length > 0);
    expect(t.of("down", key)).toHaveLength(0);
    expect(t.of("restarted", key)[0]!.data).toMatchObject({ resumed: true });
    expect(spawned[1]!.cwd).toBe(first.cwd);
    expect(t.launched[1]!.instructions).toBe(t.launched[0]!.instructions);
    expect(await t.office.send(key, "again")).toMatchObject({ status: "completed" });
    const resumed = spawned[1]!.sent.find((frame) => frame.method === method);
    expect(resumed?.params).toMatchObject({ ...id, cwd: first.cwd });
    expect(spawned[1]!.sent.some((frame) => frame.method === "thread/start" || frame.method === "session/new")).toBe(false);
  }, 60_000);

  it("starts a fresh codex conversation in a fresh snapshot when codex refuses the resume", async () => {
    const spawned = fakeVendors();
    const t = await office(SOLDIERS);
    const first = await t.office.open("cody");
    await t.office.send("cody", "hello");
    refuseResume = true;
    spawned[0]!.exit();
    // The adapter reports resumeFailed when codex refuses `thread/resume`, so the next restart opens a new thread.
    await until(() => spawned.length === 3 || t.of("down", "cody").length > 0);
    expect(t.of("restarted", "cody")[1]!.data).toMatchObject({ resumed: false });
    expect(spawned[2]!.cwd).not.toBe(first.cwd);
    expect(await t.office.send("cody", "again")).toMatchObject({ status: "completed", text: "codex done" });
    expect(spawned[2]!.sent.some((frame) => frame.method === "thread/start")).toBe(true);
  }, 60_000);
});

describe("the default policy with codex and grok soldiers (M2-AC12)", () => {
  it("shows the source `default` and a grok soldier without review, whatever the delegate file gives it", async () => {
    fakeVendors();
    const t = await office(SOLDIERS);
    expect(t.of("policy")[0]?.data).toMatchObject({ source: "default" });
    await t.office.open("gro");
    const grok = t.of("soldier_policy", "gro")[0]?.data as { kinds: string[]; message: string };
    expect(grok.kinds).toContain("build");
    expect(grok.kinds).not.toContain("review");
    expect(grok.message).toMatch(/no review/);
    await t.office.open("cody");
    expect((t.of("soldier_policy", "cody")[0]?.data as { kinds: string[] }).kinds).toEqual(expect.arrayContaining(["build", "review"]));
  }, 60_000);

  it.each(["cody", "gro"] as const)("runs the builder %s in WSP-11's snapshot, and a file it writes there is reported as a read-violation, never dropped unreported", async (key) => {
    const spawned = fakeVendors((cwd) => writeFileSync(join(cwd, "stray.txt"), "written by the soldier\n"));
    const t = await office(SOLDIERS);
    const opened = await t.office.open(key);
    expect(opened).not.toHaveProperty("branch");
    expect(opened.cwd).not.toBe(t.repo.dir);
    await t.office.send(key, "write a file");
    const violation = t.of("read_violation", key)[0]?.data as { files: string[]; cwd: string } | undefined;
    expect(violation).toMatchObject({ files: ["stray.txt"], cwd: opened.cwd });
    // The report came first; the owner's folder never held the file, and the snapshot is put back before the next turn.
    expect(existsSync(join(t.repo.dir, "stray.txt"))).toBe(false);
    await tick();
    expect(existsSync(join(opened.cwd, "stray.txt"))).toBe(false);
    expect(spawned[0]!.cwd).toBe(opened.cwd);
  }, 60_000);
});

// Review 280 C2 (WSP-8): a key a command prints reaches codex's stream in pieces; the session log on disk never holds a line of it.
describe("vendor output split across notifications (review 280 C2)", () => {
  /** A PEM key as `ssh-keygen -m PEM` prints it, built in parts so this file holds no key header; cut inside its header and body. */
  const BODY = "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun";
  const KEY = `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${BODY}\n-----END RSA ${"PRIVATE"} KEY-----\n`;
  const PIECES = [`rotating\n${KEY.slice(0, 20)}`, KEY.slice(20, 60), `${KEY.slice(60)}migrated\n`];
  const printKey = (turn: { id: string; emit: (frame: Frame) => void }) => {
    turn.emit({ method: "item/started", params: { threadId: THREAD, turnId: turn.id, item: { type: "commandExecution", id: "cmd-1", command: "cat id_rsa", status: "inProgress" } } });
    for (const delta of PIECES) turn.emit({ method: "item/commandExecution/outputDelta", params: { threadId: THREAD, turnId: turn.id, itemId: "cmd-1", delta } });
  };
  /** Every session log on disk, once one holds `marker`. */
  async function logged(dir: string, marker: string): Promise<string> {
    const logs = join(dir, ".shadow", "v2", "logs");
    for (let tries = 0; tries < 500; tries++) {
      const text = (await Promise.all((await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")))).join("\n");
      if (text.includes(marker)) return text;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no log holds ${marker}`);
  }
  const expectNoKey = (text: string) => {
    expect(text).not.toContain("BEGIN RSA");
    for (const line of [BODY.slice(0, 24), BODY.slice(24, 48), BODY.slice(-16)]) expect(text).not.toContain(line);
  };
  const deltas = (t: { events: OfficeEvent[] }) => t.events.filter((event) => (event.data as Frame | undefined)?.method === "item/commandExecution/outputDelta").length;

  it("logs a completed command's output joined and redacted as one text, never its pieces", async () => {
    fakeVendors((_cwd, turn) => {
      printKey(turn);
      turn.emit({ method: "item/completed", params: { threadId: THREAD, turnId: turn.id, item: { type: "commandExecution", id: "cmd-1", command: "cat id_rsa", status: "completed", exitCode: 0 } } });
    });
    const t = await office(SOLDIERS);
    await t.office.open("cody");
    expect(await t.office.send("cody", "rotate the key")).toMatchObject({ status: "completed" });
    expect(deltas(t)).toBe(3);
    const text = await logged(t.repo.dir, "migrated");
    expectNoKey(text);
    expect(text).toMatch(/"type":"output","item":"cmd-1","text":"rotating\\n[^"]*migrated/);
  }, 60_000);

  it.each([["whole", false], ["cut short", true]] as const)("leaves a command's output to its completed frame when that frame carries it %s, else logs it joined too", async (_shape, cut) => {
    const whole = PIECES.join("");
    fakeVendors((_cwd, turn) => {
      printKey(turn);
      const aggregatedOutput = cut ? whole.slice(30) : whole;
      turn.emit({ method: "item/completed", params: { threadId: THREAD, turnId: turn.id, item: { type: "commandExecution", id: "cmd-1", command: "cat id_rsa", status: "completed", exitCode: 0, aggregatedOutput } } });
    });
    const t = await office(SOLDIERS);
    await t.office.open("cody");
    await t.office.send("cody", "rotate the key");
    const text = await logged(t.repo.dir, "codex done");
    expect(text.includes('"type":"output"')).toBe(cut);
    // A frame codex cut past the key's header keeps none of its output: the joined record, redacted whole, stands for it.
    expectNoKey(text);
    if (cut) expect(text).toMatch(/"aggregatedOutput":"\[redacted\]"/);
  }, 60_000);

  it.each(["interrupted", "crashed"] as const)("logs the output of a turn %s mid-command joined, redacted and marked unfinished", async (end) => {
    const spawned = fakeVendors((_cwd, turn) => { printKey(turn); return "hold"; });
    const t = await office(SOLDIERS);
    await t.office.open("cody");
    const sending = t.office.send("cody", "rotate the key");
    await until(() => deltas(t) === 3);
    if (end === "interrupted") await t.office.interrupt("cody"); else spawned[0]!.exit();
    expect((await sending).status).not.toBe("completed");
    const text = await logged(t.repo.dir, "migrated");
    expectNoKey(text);
    expect(text).toMatch(/"type":"output","item":"cmd-1","unfinished":true,"text":"rotating/);
  }, 60_000);

  // Review 293 C1: a bound of 20 bytes for each item here; the office's own is its event-backlog bound, 16 MiB.
  const LONG = ["alpha\n", "beta-partial", "rest\n", "more\n"];
  const streamLong = (turn: { id: string; emit: (frame: Frame) => void }, alongside?: string) => {
    turn.emit({ method: "item/started", params: { threadId: THREAD, turnId: turn.id, item: { type: "commandExecution", id: "cmd-1", command: "make", status: "inProgress" } } });
    for (const delta of LONG) {
      turn.emit({ method: "item/commandExecution/outputDelta", params: { threadId: THREAD, turnId: turn.id, itemId: "cmd-1", delta } });
      if (alongside) turn.emit({ method: "item/commandExecution/outputDelta", params: { threadId: THREAD, turnId: turn.id, itemId: alongside, delta: `${delta.length}\n` } });
    }
  };

  it("keeps a concurrent command's output whole while another passes its own bound (review 302 C2)", async () => {
    fakeVendors((_cwd, turn) => {
      streamLong(turn, "cmd-2");
      for (const id of ["cmd-1", "cmd-2"]) turn.emit({ method: "item/completed", params: { threadId: THREAD, turnId: turn.id, item: { type: "commandExecution", id, command: "make", status: "completed", exitCode: 0 } } });
    });
    const t = await office(SOLDIERS, { heldOutputBytes: 20 });
    await t.office.open("cody");
    expect(await t.office.send("cody", "build it")).toMatchObject({ status: "completed" });
    const text = await logged(t.repo.dir, "codex done");
    expect(text).toMatch(/"type":"output","item":"cmd-1","text":"alpha\\n","droppedBytes":22/);
    expect(text).toMatch(/"type":"output","item":"cmd-2","text":"6\\n12\\n5\\n5\\n","time"/);
  }, 60_000);

  it("holds a command's output up to the bound, cut back to a whole line, and records the bytes dropped (review 293 C1)", async () => {
    fakeVendors((_cwd, turn) => {
      streamLong(turn);
      turn.emit({ method: "item/completed", params: { threadId: THREAD, turnId: turn.id, item: { type: "commandExecution", id: "cmd-1", command: "make", status: "completed", exitCode: 0, aggregatedOutput: LONG.join("") } } });
    });
    const t = await office(SOLDIERS, { heldOutputBytes: 20 });
    await t.office.open("cody");
    expect(await t.office.send("cody", "build it")).toMatchObject({ status: "completed" });
    expect(deltas(t)).toBe(4);
    const text = await logged(t.repo.dir, "codex done");
    // "beta-partial" fit the bound but ended no line; it is dropped with the rest, so 12 + 5 + 5 bytes.
    expect(text).toMatch(/"type":"output","item":"cmd-1","text":"alpha\\n","droppedBytes":22/);
    expect(text).not.toContain("rest\\nmore");
    // The completed frame's output was not checked against the text dropped, so it is not logged; the turn's end still is.
    expect(text).toMatch(/"aggregatedOutput":"\[redacted\]"/);
    expect(text).toContain('"type":"turn_end"');
  }, 60_000);

  it("marks a turn's held output unfinished with the bytes dropped when the turn is interrupted, and still logs its end", async () => {
    fakeVendors((_cwd, turn) => { streamLong(turn); return "hold"; });
    const t = await office(SOLDIERS, { heldOutputBytes: 20 });
    await t.office.open("cody");
    const sending = t.office.send("cody", "build it");
    await until(() => deltas(t) === 4);
    await t.office.interrupt("cody");
    expect((await sending).status).not.toBe("completed");
    const text = await logged(t.repo.dir, "droppedBytes");
    expect(text).toMatch(/"type":"output","item":"cmd-1","unfinished":true,"text":"alpha\\n","droppedBytes":22/);
    expect(text).toContain('"type":"turn_end"');
  }, 60_000);

  it("logs a grok message streamed in chunks whole, never a chunk's own frame", async () => {
    fakeVendors((_cwd, turn) => {
      for (const text of PIECES) turn.emit({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    });
    const t = await office(SOLDIERS);
    await t.office.open("gro");
    expect(await t.office.send("gro", "show the key")).toMatchObject({ status: "completed" });
    const text = await logged(t.repo.dir, "grok done");
    expectNoKey(text);
    expect(text).not.toContain("agent_message_chunk");
  }, 60_000);
});
