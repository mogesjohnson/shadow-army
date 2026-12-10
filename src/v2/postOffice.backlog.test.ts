import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { runPostOffice } from "./main.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, until } from "./fixture-main.testutil.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";

useOfficeHooks();

// Each test makes a real repository and opens (and often sends to) a soldier: a worktree, a snapshot and several git
// processes, measured at about 1 s to create the office, 3 s to open and 5 s to send on a loaded machine. That is real work,
// not a wait, so under load it passes the 5 s default (reviews 235, 239, 244, 247); the budget is stated here once.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 30_000 }); // Windows keeps vitest.config.ts's 60 s

// `plain` stands for a CLI whose channel has no pause (other CLIs, test doubles).
const roster = makeRoster({
  scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false },
  plain: { cli: "claude", model: "synthetic", roles: ["review"], write: false },
});

interface Probe { options: ChannelOptions; calls: string[] }

/** Channels that record pause, resume and close. `plain` (no pause, as other CLIs and test doubles) and `gate` (a send
 * that waits for it) apply to the next channel made. */
function channels(probes: Probe[], next: { plain?: boolean; gate?: Promise<void> } = {}) {
  return (options: ChannelOptions): NativeChannel => {
    const probe: Probe = { options, calls: [] };
    probes.push(probe);
    const { plain, gate } = next;
    next.plain = false; next.gate = undefined;
    const base = { async send(text: string) { probe.calls.push("send"); await gate; return { status: "completed" as const, text, refusal: false }; },
      async interrupt() {}, async respondApproval() {}, async close() { probe.calls.push("close"); } };
    return plain ? base : { ...base, pause() { probe.calls.push("pause"); }, resume() { probe.calls.push("resume"); } };
  };
}

async function makeOffice(next: { plain?: boolean; gate?: Promise<void> } = {}) {
  const repo = makeRepo(); repos.push(repo);
  const probes: Probe[] = [];
  const events: OfficeEvent[] = [];
  const made = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], channelFactory: channels(probes, next), onEvent: (event) => events.push(event) });
  offices.push(made);
  return { office: made, probes, events, next };
}

const calls = (probe: Probe | undefined) => probe?.calls.filter((call) => call === "pause" || call === "resume") ?? [];

describe("PO-7: soldiers' output pauses while the event backlog is full", () => {
  it("pauses each open channel once, skips one without pause, and resumes on the drain", async () => {
    const { office, probes, next } = await makeOffice();
    await office.open("scout");
    next.plain = true;
    await office.open("plain");
    const [scout, plain] = probes;
    office.backlog(true);
    office.backlog(true);
    expect(calls(scout)).toEqual(["pause"]);
    office.backlog(false);
    office.backlog(false);
    expect(calls(scout)).toEqual(["pause", "resume"]);
    // The channel without pause or resume was skipped without an error.
    expect(probes).toHaveLength(2);
    expect(calls(plain)).toEqual([]);
  });

  it("a drain with nothing paused does nothing", async () => {
    const { office, probes } = await makeOffice();
    await office.open("scout");
    office.backlog(false);
    expect(calls(probes[0])).toEqual([]);
  });

  it("a session opened, restarted after a crash, or reconnected while the backlog is full starts paused", async () => {
    const { office, probes, events } = await makeOffice();
    office.backlog(true);
    await office.open("scout");
    expect(calls(probes[0])).toEqual(["pause"]);
    // Every crash restarts it, paused; the fourth crash within the window takes it down.
    for (let i = 0; i < 4; i++) {
      probes[i]!.options.onEvent({ type: "closed", data: { crash: i } });
      await until(() => i < 3 ? probes.length === i + 2 : events.some((event) => event.type === "down"));
    }
    expect(probes.slice(1).map(calls)).toEqual([["pause"], ["pause"], ["pause"]]);
    await office.open("scout");
    expect(probes).toHaveLength(5);
    expect(calls(probes[4])).toEqual(["pause"]);
    office.backlog(false);
    expect(calls(probes[4])).toEqual(["pause", "resume"]);
  }, 30_000);

  it("never pauses a crashed channel awaiting its restart, nor any once the office closes", async () => {
    let finish!: () => void;
    const { office, probes } = await makeOffice({ gate: new Promise<void>((done) => { finish = done; }) });
    // A crash during a turn leaves the restart pending until the turn ends: the crashed CLI must drain, not be paused.
    const sending = office.send("scout", "long turn");
    await until(() => probes[0]?.calls.includes("send") ?? false);
    probes[0]!.options.onEvent({ type: "closed", data: { crash: 0 } });
    office.backlog(true);
    expect(calls(probes[0])).toEqual([]);
    finish();
    await sending;
    // The restart, made while the backlog is full, starts paused.
    await until(() => probes.length === 2);
    expect(calls(probes[1])).toEqual(["pause"]);
    office.backlog(false);
    await office.close();
    office.backlog(true);
    expect(probes[1]!.calls).toEqual(["pause", "resume", "close"]);
  });

  it("a stop reads the stopped turn's end while the backlog stays full", async () => {
    const { office, probes } = await makeOffice();
    await office.open("scout");
    office.backlog(true);
    await office.interrupt("scout");
    office.backlog(true);
    expect(calls(probes[0])).toEqual(["pause", "resume"]);
  });

  it("a stop during a turn keeps its channel reading until the turn settles, then pauses it while still full (review 219 C1, C2)", async () => {
    let finish!: () => void;
    const { office, probes } = await makeOffice({ gate: new Promise<void>((done) => { finish = done; }) });
    const sending = office.send("scout", "long turn");
    await until(() => probes[0]?.calls.includes("send") ?? false);
    office.backlog(true);
    await office.interrupt("scout");
    // A drain and a full backlog again while the stopped turn settles leave its channel reading.
    office.backlog(false);
    office.backlog(true);
    expect(calls(probes[0])).toEqual(["pause", "resume", "resume"]);
    finish();
    await sending;
    expect(calls(probes[0])).toEqual(["pause", "resume", "resume", "pause"]);
    office.backlog(false);
    expect(calls(probes[0])).toEqual(["pause", "resume", "resume", "pause", "resume"]);
  });

  it("a stop with no turn running leaves the channel reading only until the next send (review 219 C1)", async () => {
    const { office, probes } = await makeOffice();
    await office.open("scout");
    office.backlog(true);
    await office.interrupt("scout");
    await office.send("scout", "next");
    expect(calls(probes[0])).toEqual(["pause", "resume", "pause"]);
  });

  it("a stop that lands after the stopped end was read leaves the channel paused, not reading until the next send (review 226 C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const probes: Probe[] = [];
    let late: Promise<void> | undefined;
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], channelFactory: channels(probes),
      // The guard line comes after the turn's end was read, while run() is still active (containment, write finalize).
      onEvent: (event) => { if (event.type === "guard") late = offices[0]!.interrupt("scout"); } });
    offices.push(made);
    await made.open("scout");
    made.backlog(true);
    expect(calls(probes[0])).toEqual(["pause"]);
    await made.send("scout", "a turn");
    await late;
    // The late stop has no ended turn to read, so it neither resumes the channel nor leaves a flag that skips the next pause.
    expect(calls(probes[0])).toEqual(["pause", "pause"]);
    made.backlog(false);
    expect(calls(probes[0])).toEqual(["pause", "pause", "resume"]);
    // A flag left set would skip this pause.
    made.backlog(true);
    expect(calls(probes[0])).toEqual(["pause", "pause", "resume", "pause"]);
  });

  it("closing while paused closes every channel and pauses none again", async () => {
    const { office, probes } = await makeOffice();
    await office.open("scout");
    office.backlog(true);
    await office.close();
    office.backlog(false);
    office.backlog(true);
    expect(probes[0]!.calls).toEqual(["pause", "close"]);
  });
});

describe("PO-7: the entry point passes the event writer's backlog to the office", () => {
  it("a backlog full from the first event pauses the soldiers' output through the office", async () => {
    const repo = makeRepo(); repos.push(repo);
    const stdin = new PassThrough();
    stdin.end(`${JSON.stringify({ credential, starter: 777 })}\n`);
    // A reader that never takes anything, and reports 32 MiB queued: the backlog is full from the first event.
    const stream = new Writable({ write(_chunk, _encoding, _done) {} });
    Object.defineProperty(stream, "writableLength", { get: () => 32 * 1024 * 1024 });
    const probes: Probe[] = [];
    const server = await runPostOffice({ cwd: repo.dir, roster, live: true, channelFactory: channels(probes), startTimeOf: async (pid) => pid === 777 ? "77" : pid === process.pid ? "1000" : null, onShutdown: () => {} },
      { stdin, protect: async () => "memory protection: none", watch: () => ({ stop() {} }), output: () => ({ stream, close: async () => {} }) });
    expect(server).toBeDefined();
    try {
      await server!.office.open("scout");
      expect(calls(probes[0])).toEqual(["pause"]);
    } finally { await server!.close(); process.exitCode = undefined; }
  });
});

describe("PO-8: the owner's stop line names each background task claude did not stop (review 220)", () => {
  const raw = (options: ChannelOptions, data: Record<string, unknown>) => options.onEvent({ type: "raw", data: { type: "system", ...data } });
  /** A claude-like channel: `run <ids>` starts those tasks and ends its turn; `stop` is what its interrupt does. */
  async function tasks(stop: (options: ChannelOptions) => Promise<void>) {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, backgroundPollMs: 10, onEvent: (event) => events.push(event),
      channelFactory: (options) => ({ async send(text: string) {
        for (const id of text.split(" ").slice(1)) raw(options, { subtype: "task_started", task_id: id });
        return { status: "completed" as const, text, refusal: false };
      }, interrupt: () => stop(options), async respondApproval() {}, async close() {} }) });
    offices.push(made);
    const run = async (text: string) => {
      const state = { done: false }, result = made.send("scout", text).finally(() => { state.done = true; });
      await until(() => events.some((event) => event.type === "background_work"), { timeoutMs: 20_000, what: "background_work event" });
      return { result, state };
    };
    return { office: made, run };
  }

  it("holds the turn until the stop is answered, then names the refused task with claude's reason", async () => {
    let answer!: () => void;
    const { office, run } = await tasks(async (options) => {
      await new Promise<void>((done) => { answer = done; });
      raw(options, { subtype: "task_notification", task_id: "t1", status: "stopped" });
      options.onEvent({ type: "error", data: { kind: "other", message: "Claude did not stop background task t2 (refused); it is still running", task: "t2" } });
    });
    const turn = await run("run t1 t2");
    const stopping = office.interrupt("scout");
    await new Promise((done) => setTimeout(done, 100));
    expect(turn.state.done).toBe(false);
    answer();
    await stopping;
    const result = await turn.result;
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toBe("background task t2 was still running when the turn was stopped (Claude did not stop background task t2 (refused); it is still running); "
      + "it may still change files, and the soldier's next turn waits for it; nothing is applied");
  });

  it("says claude stopped the tasks when each one ended with the stop, and the turn is still interrupted", async () => {
    const { office, run } = await tasks(async (options) => { raw(options, { subtype: "task_notification", task_id: "t3", status: "stopped" }); });
    const turn = await run("run t3");
    await office.interrupt("scout");
    const result = await turn.result;
    expect([result.status, result.error?.message]).toEqual(["interrupted", "the turn was stopped, and claude stopped background task t3 (stop_task); nothing is applied"]);
  });

  it("pauses again at the turn's end after a late stop that resumed to read a refused task's answer (review 235 C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [], seen: string[] = [];
    let late: Promise<void> | undefined;
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, backgroundPollMs: 10,
      // The second stop lands after the held turn ended, while its guard and audit still run.
      onEvent: (event) => { events.push(event); if (event.type === "guard") late = made.interrupt("scout"); },
      channelFactory: (options) => ({ async send(text: string) {
        raw(options, { subtype: "task_started", task_id: "t2" });
        return { status: "completed" as const, text, refusal: false };
      }, async interrupt() {
        options.onEvent({ type: "error", data: { kind: "other", message: "Claude did not stop background task t2 (refused)", task: "t2" } });
      }, async respondApproval() {}, async close() {}, pause() { seen.push("pause"); }, resume() { seen.push("resume"); } }) });
    offices.push(made);
    await made.open("scout");
    made.backlog(true);
    const result = made.send("scout", "run t2");
    await until(() => events.some((event) => event.type === "background_work"), { timeoutMs: 20_000, what: "background_work event" });
    await made.interrupt("scout");
    expect((await result).status).toBe("interrupted");
    await late;
    // The late stop resumed the channel to read the stop_task answer; the turn's end pauses it again while the backlog is full.
    expect(seen.at(-2)).toBe("resume");
    expect(seen.at(-1)).toBe("pause");
  });
});
