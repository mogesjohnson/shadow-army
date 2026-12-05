import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { runPostOffice } from "./main.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, until } from "./fixture-main.testutil.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";

useOfficeHooks();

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
