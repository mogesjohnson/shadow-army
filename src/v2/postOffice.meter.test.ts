import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import type { ChannelEvent, ChannelOptions, NativeChannel, TurnResult } from "./channel.js";
import { PostOffice, TrustNeeded, type OfficeEvent, type OfficeOptions } from "./postOffice.js";
import { startOfficeServer } from "./server.js";
import { credential, until } from "./fixture-main.testutil.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";

useOfficeHooks();
// Each test opens a soldier on a real repository and snapshot: about 1 s to make the office and 3 s to open on a loaded machine.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 30_000 });

const rosterFor = (cli: "claude" | "codex" | "grok") => makeRoster({ scout: { cli, model: "synthetic", roles: ["review"], write: false } });

/** One turn of a fake claude: the events it emits, then its result (by default completed, its text the message's). */
type Turn = (emit: (event: ChannelEvent) => void, text: string) => Promise<Partial<TurnResult> | void> | Partial<TurnResult> | void;
/** `opened`: each channel's options (CH-9's resume id among them); `onOpen` runs just after a channel is made. */
interface Fake { turns: Turn[]; sent: string[]; channels: number; instructions: string[]; closeMs?: number; opened: Array<ChannelOptions & { resumeSessionId?: string }>; onOpen?: (channel: ChannelOptions & { resumeSessionId?: string }) => void }

// Claude's frames as its channel forwards them: the raw frame, then the usage event the adapter reads from it.
const assistant = (id: string, tokens: number, parent: string | null = null): ChannelEvent[] => [
  { type: "raw", data: { type: "assistant", parent_tool_use_id: parent, message: { id } } },
  { type: "usage", data: parent === null ? { scope: "main", contextTokens: tokens, raw: {} } : { scope: "auxiliary", raw: {} } },
];
const streamStart = (id: string, tokens: number): ChannelEvent[] => [
  { type: "raw", data: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id } } } },
  { type: "usage", data: { scope: "main", contextTokens: tokens, raw: {} } },
];
const turnEnd = (contextWindow: number): ChannelEvent => ({ type: "usage", data: { scope: "turn", contextWindow, raw: {} } });
const emitting = (...events: ChannelEvent[][]): Turn => (emit) => { for (const event of events.flat()) emit(event); };

async function makeOffice(options: Partial<OfficeOptions> = {}, cli: "claude" | "codex" | "grok" = "claude") {
  const repo = makeRepo(); repos.push(repo);
  const fake: Fake = { turns: [], sent: [], channels: 0, instructions: [], opened: [] };
  const events: OfficeEvent[] = [];
  const channelFactory = (channel: ChannelOptions): NativeChannel => {
    fake.channels++;
    fake.instructions.push(channel.instructions);
    fake.opened.push(channel);
    if (fake.onOpen) setTimeout(() => fake.onOpen?.(channel), 0);
    return {
      async send(text: string) {
        fake.sent.push(text);
        const result = await fake.turns.shift()?.(channel.onEvent, text);
        return { status: "completed", text: `reply to ${text}`, refusal: false, ...(result ?? {}) };
      },
      async interrupt() {}, async respondApproval() {},
      async close() { if (fake.closeMs) await new Promise((done) => setTimeout(done, fake.closeMs)); },
    };
  };
  const factories = cli === "codex" ? { codexFactory: channelFactory } : cli === "grok" ? { grokFactory: channelFactory } : { channelFactory };
  const office = await PostOffice.create({ cwd: repo.dir, credential, roster: rosterFor(cli), restartDelaysMs: [0, 0, 0], ...factories, onEvent: (event) => events.push(event), ...options });
  offices.push(office);
  return { office, fake, events };
}

describe("the post office keeps each soldier's meter (SES-2, SES-3, SES-8)", () => {
  it("reads nothing before the CLI reports a size, then the main conversation's size on the default line", async () => {
    const { office, fake } = await makeOffice();
    await office.open("scout");
    expect(office.meter("scout")).toBeUndefined();
    fake.turns.push(emitting(assistant("msg_A", 60_000), assistant("sub_1", 5_000, "toolu_1")));
    await office.send("scout", "look");
    expect(office.meter("scout")).toMatchObject({ contextTokens: 60_000, handoffLine: 180_000, step: 30, nearHandoff: false });
  });

  it("keeps a newer request's 165,000 over an older request's late 142,000, and takes a newer request's 40,000 after a compaction", async () => {
    const { office, fake } = await makeOffice();
    // claude's `model_changed` frame between a frame and its usage event leaves the identity (review self-review P3).
    const late = assistant("msg_A", 142_000);
    fake.turns.push(emitting(streamStart("msg_A", 120_000), streamStart("msg_B", 165_000), [late[0]!, { type: "raw", data: { type: "model_changed" } }, late[1]!]));
    await office.send("scout", "look");
    expect(office.meter("scout")).toMatchObject({ contextTokens: 165_000, nearHandoff: true });
    fake.turns.push(emitting(streamStart("msg_C", 40_000)));
    await office.send("scout", "again");
    expect(office.meter("scout")).toMatchObject({ contextTokens: 40_000, nearHandoff: false });
  });

  it("uses the soldier's handoffAt, kept below the window its CLI reports", async () => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 250_000 } });
    fake.turns.push(emitting(assistant("msg_A", 100_000)));
    await office.send("scout", "look");
    expect(office.meter("scout")!.handoffLine).toBe(250_000);
    fake.turns.push(emitting(assistant("msg_B", 120_000), [turnEnd(200_000)]));
    await office.send("scout", "again");
    expect(office.meter("scout")).toMatchObject({ handoffLine: 199_999, windowFraction: 0.6 });
  });
});

describe("the handoff at the line (SES-4, M4-AC2)", () => {
  const SUMMARY = "working on: the meter\ndone: the wiring\ndecided: ids\nfiles: meter.ts\nopen: none";
  /** A turn that crosses a 100k line, then the handoff request's turn, which waits for `gate` and returns `reply`. */
  async function crossed(reply: Partial<TurnResult> = { text: SUMMARY }, options: Partial<OfficeOptions> = {}) {
    const made = await makeOffice({ handoffAt: { scout: 100_000 }, handoffHold: true, ...options });
    let open!: () => void;
    const gate = new Promise<void>((done) => { open = done; });
    made.fake.turns.push(emitting(assistant("msg_A", 120_000)), async () => { await gate; return reply; });
    await made.office.send("scout", "look");
    return { ...made, open };
  }
  const states = (events: OfficeEvent[]) => events.filter((event) => event.type === "handoff").map((event) => (event.data as { state: string }).state);

  it("moves from preparing handoff to handoff ready, holds messages, and accept starts a fresh session with the summary", async () => {
    const { office, fake, events, open } = await crossed();
    expect(office.handoff("scout")).toMatchObject({ state: "preparing handoff", held: 0 });
    const held = office.send("scout", "next task");
    expect(office.handoff("scout")!.held).toBe(1);
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(office.handoff("scout")).toEqual({ state: "handoff ready", summary: SUMMARY, held: 1, choices: ["accept", "edit", "keep going"] });
    expect(fake.sent).toEqual(["look", expect.stringContaining("working on, done, decided, files, open")]);
    expect(() => office.keepGoing("nobody")).toThrow(/no handoff card/);
    const fresh = await office.acceptHandoff("scout");
    await held;
    expect(fake.channels).toBe(2);
    expect(fake.instructions[1]).toContain(SUMMARY);
    expect(fake.instructions[0]).not.toContain(SUMMARY);
    expect(fake.sent.at(-1)).toBe("next task");
    expect(office.held("scout")!.session).toBe(fresh.session);
    expect(office.handoff("scout")).toBeUndefined();
    expect(states(events)).toEqual(["preparing handoff", "handoff ready", "closed"]);
  });

  it("edit starts the fresh session with the owner's text instead", async () => {
    const { office, fake, open } = await crossed();
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    await expect(office.editHandoff("scout", "  ")).rejects.toThrow(/empty/);
    await office.editHandoff("scout", "owner's summary");
    expect(fake.instructions[1]).toContain("owner's summary");
    expect(fake.instructions[1]).not.toContain(SUMMARY);
  });

  it("keep going releases held messages in order in the same session, and asks again only after 20k more", async () => {
    const { office, fake, open } = await crossed();
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    fake.turns.push(emitting(assistant("msg_B", 130_000)), emitting(assistant("msg_C", 135_000)));
    const first = office.send("scout", "one"), second = office.send("scout", "two");
    await expect(office.acceptHandoff("nobody")).rejects.toThrow(/no handoff card/);
    office.keepGoing("scout");
    await Promise.all([first, second]);
    expect(fake.sent.slice(-2)).toEqual(["one", "two"]);
    expect(fake.channels).toBe(1);
    expect(office.handoff("scout")).toBeUndefined();
    fake.turns.push(emitting(assistant("msg_D", 140_000)));
    await office.send("scout", "three");
    expect(office.handoff("scout")).toMatchObject({ state: "preparing handoff" });
  });

  it("a failed summary request leaves the card ready with its reason; plain accept is refused and retry asks again (review 307 C3)", async () => {
    const { office, fake, open } = await crossed({ status: "failed", text: "", error: { kind: "transport", message: "Claude connection lost" } });
    const held = office.send("scout", "next task");
    expect(() => office.keepGoing("scout")).toThrow(/still preparing/);
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(office.handoff("scout")).toEqual({ state: "handoff ready", reason: "Claude connection lost", held: 1, choices: ["edit", "retry", "keep going"] });
    expect(fake.sent).not.toContain("next task");
    await expect(office.acceptHandoff("scout")).rejects.toThrow(/no summary \(Claude connection lost\); retry, edit it or keep going/);
    fake.turns.push(() => ({ text: SUMMARY }));
    office.retryHandoff("scout");
    await until(() => office.handoff("scout")?.summary === SUMMARY);
    expect(office.handoff("scout")).toMatchObject({ held: 1, choices: ["accept", "edit", "keep going"] });
    await office.acceptHandoff("scout");
    await held;
    expect(fake.instructions[1]).toContain(SUMMARY);
    expect(fake.sent.at(-1)).toBe("next task");
  });

  it("a crash before the request goes never asks the restarted conversation; only edit or keep going is offered (review 307 C3)", async () => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 100_000 }, handoffHold: true });
    fake.turns.push(async (emit) => { emitting(assistant("msg_A", 120_000))(emit, ""); emit({ type: "closed", data: {} }); return { status: "failed", error: { kind: "transport", message: "claude exited" } }; });
    await office.send("scout", "look");
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(office.handoff("scout")).toMatchObject({ reason: expect.stringContaining("conversation to summarize is gone"), choices: ["edit", "keep going"] });
    expect(fake.sent).toEqual(["look"]);
    await expect(office.acceptHandoff("scout")).rejects.toThrow(/no summary/);
    expect(() => office.retryHandoff("scout")).toThrow(/the session that reached the line is gone/);
  });

  it("a stop on the turn that reached the line stops the request too, and the card is ready with the reason", async () => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 100_000 }, handoffHold: true });
    let end!: () => void;
    const gate = new Promise<void>((done) => { end = done; });
    fake.turns.push(async (emit) => { emitting(assistant("msg_A", 120_000))(emit, ""); await gate; return { status: "interrupted" }; });
    const turn = office.send("scout", "look");
    await until(() => office.handoff("scout") !== undefined);
    await office.interrupt("scout");
    end();
    await turn;
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(office.handoff("scout")).toMatchObject({ reason: "you stopped the turn before the request went" });
    expect(fake.sent).toEqual(["look"]);
  });

  it("a message sent after keep going waits behind the messages the card held", async () => {
    const { office, fake, open } = await crossed();
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    let end!: () => void;
    const gate = new Promise<void>((done) => { end = done; });
    fake.turns.push(async () => { await gate; }, () => {});
    const first = office.send("scout", "one");
    office.keepGoing("scout");
    const later = office.send("scout", "two");
    await until(() => fake.sent.includes("one"));
    end();
    await Promise.all([first, later]);
    expect(fake.sent.slice(-2)).toEqual(["one", "two"]);
  });

  it("a session closed before the owner chooses fails its held messages with the reason, never silently", async () => {
    const { office, open } = await crossed();
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    const held = expect(office.send("scout", "next task")).rejects.toThrow(/session closed before you chose; the message was not sent/);
    await office.closeSession("scout");
    await held;
    expect(office.handoff("scout")).toBeUndefined();
  });

  it("after keep going, a compaction below the line keeps the 20k target: 95k then 100k does not ask, 141k does (review 307 C4)", async () => {
    const { office, fake, open } = await crossed();
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    office.keepGoing("scout");
    fake.turns.push(emitting(assistant("msg_B", 95_000)), emitting(assistant("msg_C", 100_000)));
    await office.send("scout", "after the compaction");
    await office.send("scout", "regrown 5k");
    expect(office.handoff("scout")).toBeUndefined();
    fake.turns.push(emitting(assistant("msg_D", 141_000)));
    await office.send("scout", "past the target");
    expect(office.handoff("scout")).toMatchObject({ state: "preparing handoff" });
  });

  it("a stop on a message keep going released holds the rest until g or a new message, which goes first (review 307 C2, MSG-9)", async () => {
    const { office, fake, open } = await crossed();
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    let end!: () => void;
    const gate = new Promise<void>((done) => { end = done; });
    fake.turns.push(async () => { await gate; return { status: "interrupted" }; });
    const first = office.send("scout", "one"), second = office.send("scout", "two");
    office.keepGoing("scout");
    await until(() => fake.sent.includes("one"));
    await office.interrupt("scout");
    end();
    expect((await first).status).toBe("interrupted");
    await new Promise((done) => setTimeout(done, 200));
    expect(fake.sent).not.toContain("two");
    const third = office.send("scout", "three");
    await Promise.all([second, third]);
    expect(fake.sent.slice(-2)).toEqual(["three", "two"]);
    expect(() => office.sendHeld("scout")).toThrow(/no queue held/);
  });

  it("keep going after a login-needed close keeps the messages queued, in order, until the reconnect (review 307 C5, MSG-3)", async () => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 100_000 }, handoffHold: true });
    fake.turns.push(emitting(assistant("msg_A", 120_000)), (emit) => {
      emit({ type: "error", data: { kind: "login_needed", message: "Not logged in" } });
      emit({ type: "closed", data: {} });
      return { status: "failed", text: "", error: { kind: "login_needed", message: "Not logged in" } };
    });
    await office.send("scout", "look");
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(office.handoff("scout")).toMatchObject({ reason: "Not logged in", choices: ["edit", "keep going"] });
    const first = office.send("scout", "one"), second = office.send("scout", "two");
    office.keepGoing("scout");
    await new Promise((done) => setTimeout(done, 200));
    expect(fake.sent).not.toContain("one");
    await office.open("scout");
    await Promise.all([first, second]);
    expect(fake.channels).toBe(2);
    expect(fake.sent.slice(-2)).toEqual(["one", "two"]);
  });

  /** Review 311: keep going with two messages waiting, the first running behind `gate` and ending as `turn` says. */
  async function released(turn: Turn, options: Partial<OfficeOptions> = {}, closeMs = 0) {
    const made = await crossed(undefined, options);
    made.fake.closeMs = closeMs;
    made.open();
    await until(() => made.office.handoff("scout")?.state === "handoff ready");
    made.fake.turns.push(turn);
    const first = made.office.send("scout", "one");
    let failed: unknown;
    const second = made.office.send("scout", "two").catch((error: unknown) => { failed = error; return undefined; });
    made.office.keepGoing("scout");
    await until(() => made.fake.sent.includes("one"));
    return { ...made, first, second, failed: () => failed };
  }

  it("a CLI exit on a released message sends the next one once the restart is up: only your stop holds it (review 311 C1, MSG-3)", async () => {
    const { fake, first, second } = await released((emit) => { emit({ type: "closed", data: {} }); return { status: "interrupted", text: "" }; });
    expect((await first).status).toBe("interrupted");
    await until(() => fake.sent.includes("two"), { what: "the queued message after the restart" });
    expect((await second)?.status).toBe("completed");
    expect(fake.channels).toBe(2);
  });

  it("a login-needed exit on a released message keeps the next one until the reconnect, then sends it (review 311 C1, MSG-3)", async () => {
    const { office, fake, first, second } = await released((emit) => {
      emit({ type: "error", data: { kind: "login_needed", message: "Not logged in" } });
      emit({ type: "closed", data: {} });
      return { status: "interrupted", text: "", error: { kind: "login_needed", message: "Not logged in" } };
    });
    await first;
    await office.open("scout");
    await until(() => fake.sent.includes("two"), { what: "the queued message after the reconnect" });
    expect((await second)?.status).toBe("completed");
    expect(fake.sent.slice(-2)).toEqual(["one", "two"]);
  });

  it("a CLI exit past the crash budget on a released message keeps the next one queued until the reconnect (review 313 C1, MSG-3)", async () => {
    // No restart delays: the first crash is past the budget, so its restart takes the soldier down once the old CLI has closed.
    const { office, fake, events, first, second, failed } = await released((emit) => { emit({ type: "closed", data: {} }); return { status: "interrupted", text: "" }; }, { restartDelaysMs: [] }, 300);
    expect((await first).status).toBe("interrupted");
    await until(() => events.some((event) => event.type === "down"), { what: "the restart past the budget" });
    await new Promise((done) => setTimeout(done, 100));
    expect(failed()).toBeUndefined();
    expect(fake.sent).not.toContain("two");
    await office.open("scout");
    await until(() => fake.sent.includes("two"), { what: "the queued message after the reconnect" });
    expect((await second)?.status).toBe("completed");
    expect(failed()).toBeUndefined();
  });

  it("a CLI exit whose restart meets a trust card keeps the next message queued until the card is trusted (review 316 C1, MSG-3)", async () => {
    const home = await mkdtemp(join(homedir(), ".sa-test-meter-home-"));
    try {
      const { office, fake, events, open } = await crossed(undefined, { trustHome: home });
      open();
      await until(() => office.handoff("scout")?.state === "handoff ready");
      // A new policy file between turns: only the restart's gate meets it.
      await writeFile(join(repos.at(-1)!.dir, "rules.md"), "Be brief.\n");
      fake.turns.push((emit) => { emit({ type: "closed", data: {} }); return { status: "interrupted", text: "" }; });
      const first = office.send("scout", "one");
      let failed: unknown;
      const second = office.send("scout", "two").catch((error: unknown) => { failed = error; return undefined; });
      office.keepGoing("scout");
      expect((await first).status).toBe("interrupted");
      await until(() => events.some((event) => event.type === "trust_wait"), { what: "the restart meeting the card" });
      await new Promise((done) => setTimeout(done, 200));
      expect(failed).toBeUndefined();
      expect(fake.sent).not.toContain("two");
      expect(events.some((event) => event.type === "notice" && JSON.stringify(event.data).includes("1 queued message(s) wait for the trust card"))).toBe(true);
      const shown = await office.armyTrusted().then(() => undefined, (error: unknown) => error);
      expect(shown).toBeInstanceOf(TrustNeeded);
      const trust = (shown as TrustNeeded).answer.trust;
      await office.trust(trust.card, trust.rows.flatMap((row) => row.kind === "file" ? [row.hash] : []));
      expect((await second)?.status).toBe("completed");
      expect(failed).toBeUndefined();
      expect(fake.channels).toBe(2);
      expect(fake.sent.slice(-2)).toEqual(["one", "two"]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("a crash before the request goes asks the conversation claude resumed by id, so the summary still comes (review 318 C3, CH-9)", async () => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 100_000 }, handoffHold: true });
    fake.turns.push(async (emit) => { emitting(assistant("msg_A", 120_000))(emit, ""); emit({ type: "closed", data: { sessionId: "sess-1" } }); return { status: "failed", error: { kind: "transport", message: "claude exited" } }; });
    fake.turns.push(() => ({ text: SUMMARY }));
    await office.send("scout", "look");
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(fake.opened.map((one) => one.resumeSessionId)).toEqual([undefined, "sess-1"]);
    expect(office.handoff("scout")).toMatchObject({ summary: SUMMARY, choices: ["accept", "edit", "keep going"] });
  });

  it("a resume the CLI refuses starts a fresh conversation at once, not counted as a crash, and says so (review 318 C1, CH-9)", async () => {
    // One crash allowed: a refusal counted as a second would take the soldier down.
    const { office, fake, events } = await makeOffice({ restartDelaysMs: [0] });
    fake.onOpen = (channel) => { if (channel.resumeSessionId) channel.onEvent({ type: "closed", data: { sessionId: channel.resumeSessionId, resumeFailed: true } }); };
    fake.turns.push((emit) => { emit({ type: "closed", data: { sessionId: "sess-1" } }); return { status: "interrupted", text: "" }; });
    expect((await office.send("scout", "one")).status).toBe("interrupted");
    await until(() => fake.channels === 3 || events.some((event) => event.type === "down"), { what: "the fresh start after the refusal" });
    expect(events.filter((event) => event.type === "down")).toEqual([]);
    expect(fake.opened.map((one) => one.resumeSessionId)).toEqual([undefined, "sess-1", undefined]);
    expect(events.filter((event) => event.type === "notice" && (event.data as { kind?: string }).kind === "resume_failed")).toHaveLength(1);
    expect((await office.send("scout", "two")).status).toBe("completed");
  });

  it("a message sent during the trust hold runs the gate again and lets the queue go once the card no longer applies (review 318 C2, MSG-3)", async () => {
    const home = await mkdtemp(join(homedir(), ".sa-test-meter-home-"));
    try {
      const { office, fake, events, open } = await crossed(undefined, { trustHome: home });
      open();
      await until(() => office.handoff("scout")?.state === "handoff ready");
      const rules = join(repos.at(-1)!.dir, "rules.md");
      await writeFile(rules, "Be brief.\n");
      fake.turns.push((emit) => { emit({ type: "closed", data: {} }); return { status: "interrupted", text: "" }; });
      const first = office.send("scout", "one");
      const second = office.send("scout", "two");
      office.keepGoing("scout");
      expect((await first).status).toBe("interrupted");
      const held = (count: number) => events.some((event) => event.type === "notice" && JSON.stringify(event.data).includes(`${count} queued message(s) wait for the trust card`));
      await until(() => held(1), { what: "the queue held on the card" });
      // The owner puts the file back: the card no longer applies, and nothing calls trust().
      await rm(rules);
      const third = office.send("scout", "three");
      expect(held(2)).toBe(true);
      expect((await second).status).toBe("completed");
      expect((await third).status).toBe("completed");
      expect(fake.sent.slice(-2)).toEqual(["two", "three"]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("a stop after the next line moves the waiting message onto the new card, ahead of later ones (review 311 C2, MSG-9)", async () => {
    let end!: () => void;
    const gate = new Promise<void>((done) => { end = done; });
    const { office, fake, first, second } = await released(async (emit) => { emitting(assistant("msg_B", 141_000))(emit, ""); await gate; return { status: "interrupted" }; });
    await until(() => office.handoff("scout") !== undefined);
    await office.interrupt("scout");
    end();
    expect((await first).status).toBe("interrupted");
    await until(() => office.handoff("scout")?.state === "handoff ready");
    await until(() => office.handoff("scout")?.held === 1, { what: "the older message on the new card" });
    const third = office.send("scout", "three");
    await until(() => office.handoff("scout")?.held === 2);
    await office.editHandoff("scout", "the owner's summary");
    await Promise.all([second, third]);
    expect(fake.sent.slice(-2)).toEqual(["two", "three"]);
  });

  it("closing the soldier while a released message runs fails the waiting one at once; a reopen sends nothing old (review 311 C3)", async () => {
    let end!: () => void;
    const gate = new Promise<void>((done) => { end = done; });
    const { office, fake, first, failed } = await released(async () => { await gate; return { status: "interrupted" }; });
    const closing = office.closeSession("scout");
    await until(() => failed() !== undefined, { what: "the waiting message's failure" });
    expect(String(failed())).toMatch(/session closed while the message was held; the message was not sent/);
    end();
    await first;
    await closing;
    await office.open("scout");
    await new Promise((done) => setTimeout(done, 200));
    expect(fake.sent).not.toContain("two");
  });
});

describe("a server caller can still turn the handoff hold off (review 307 C1)", () => {
  const stamps = async (pid: number) => pid === process.pid ? "1000" : pid === process.ppid ? "50" : null;

  it("a server started with handoffHold false answers a /send past the line, and the next one too", async () => {
    const repo = makeRepo(); repos.push(repo);
    let turn = 0;
    const factory = (channel: ChannelOptions): NativeChannel => ({
      async send(text: string) { if (turn++ === 0) emitting(assistant("msg_A", 120_000))(channel.onEvent, text); return { status: "completed", text: `reply to ${text}`, refusal: false }; },
      async interrupt() {}, async respondApproval() {}, async close() {},
    });
    const server = await startOfficeServer({ cwd: repo.dir, credential, roster: rosterFor("claude"), live: true, startTimeOf: stamps, channelFactory: factory, handoffAt: { scout: 100_000 }, handoffHold: false });
    try {
      const send = (text: string) => fetch(`${server.url}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "send", soldier: "scout", text }) });
      expect((await send("look")).status).toBe(200);
      expect((await send("next")).status).toBe(200);
      expect(server.office.meter("scout")).toMatchObject({ contextTokens: 120_000, handoffLine: 100_000 });
      expect(server.office.handoff("scout")).toBeUndefined();
    } finally { await server.close(); }
  });
});

describe("codex and grok readings in the post office (review 307 C6)", () => {
  // The adapters drop older-turn (codex) and other-session (both) updates before a main reading, so the post office takes
  // what arrives in order. grok: untested (fakes only); live provider ordering is not verified here.
  it.each(["codex", "grok"] as const)("%s: a lower reading after a compaction is taken, and the next crossing opens the handoff", async (cli) => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 100_000 }, handoffHold: true }, cli);
    const main = (contextTokens: number): ChannelEvent => ({ type: "usage", data: { scope: "main", contextTokens, contextWindow: 258_400, raw: {} } });
    fake.turns.push(emitting([main(90_000), { type: "usage", data: { scope: "auxiliary", raw: {} } }]), emitting([main(30_000)]), emitting([main(110_000)]));
    await office.send("scout", "first");
    expect(office.meter("scout")).toMatchObject({ contextTokens: 90_000, handoffLine: 100_000 });
    await office.send("scout", "compacted");
    expect(office.meter("scout")).toMatchObject({ contextTokens: 30_000 });
    expect(office.handoff("scout")).toBeUndefined();
    await office.send("scout", "regrown");
    expect(office.meter("scout")).toMatchObject({ contextTokens: 110_000 });
    expect(office.handoff("scout")).toMatchObject({ state: "preparing handoff" });
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(fake.sent.at(-1)).toContain("working on, done, decided, files, open");
  });
});
