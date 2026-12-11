import { describe, expect, it, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import type { ChannelEvent, ChannelOptions, NativeChannel, TurnResult } from "./channel.js";
import { PostOffice, type OfficeEvent, type OfficeOptions } from "./postOffice.js";
import { credential, until } from "./fixture-main.testutil.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";

useOfficeHooks();
// Each test opens a soldier on a real repository and snapshot: about 1 s to make the office and 3 s to open on a loaded machine.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 30_000 });

const roster = makeRoster({ scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false } });

/** One turn of a fake claude: the events it emits, then its result (by default completed, its text the message's). */
type Turn = (emit: (event: ChannelEvent) => void, text: string) => Promise<Partial<TurnResult> | void> | Partial<TurnResult> | void;
interface Fake { turns: Turn[]; sent: string[]; channels: number; instructions: string[] }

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

async function makeOffice(options: Partial<OfficeOptions> = {}) {
  const repo = makeRepo(); repos.push(repo);
  const fake: Fake = { turns: [], sent: [], channels: 0, instructions: [] };
  const events: OfficeEvent[] = [];
  const channelFactory = (channel: ChannelOptions): NativeChannel => {
    fake.channels++;
    fake.instructions.push(channel.instructions);
    return {
      async send(text: string) {
        fake.sent.push(text);
        const result = await fake.turns.shift()?.(channel.onEvent, text);
        return { status: "completed", text: `reply to ${text}`, refusal: false, ...(result ?? {}) };
      },
      async interrupt() {}, async respondApproval() {}, async close() {},
    };
  };
  const office = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], channelFactory, onEvent: (event) => events.push(event), ...options });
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
  async function crossed(reply: Partial<TurnResult> = { text: SUMMARY }) {
    const made = await makeOffice({ handoffAt: { scout: 100_000 } });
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
    expect(office.handoff("scout")).toEqual({ state: "handoff ready", summary: SUMMARY, held: 1 });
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

  it("a stream that dies while preparing leaves the card ready with its reason, and messages stay held", async () => {
    const { office, fake, open } = await crossed({ status: "failed", text: "", error: { kind: "transport", message: "Claude connection lost" } });
    const held = office.send("scout", "next task");
    expect(() => office.keepGoing("scout")).toThrow(/still preparing/);
    open();
    await until(() => office.handoff("scout")?.state === "handoff ready");
    expect(office.handoff("scout")).toEqual({ state: "handoff ready", reason: "Claude connection lost", held: 1 });
    expect(fake.sent).not.toContain("next task");
    await office.acceptHandoff("scout");
    await held;
    expect(fake.instructions[1]).not.toContain("handoff summary");
    expect(fake.sent.at(-1)).toBe("next task");
  });

  it("a stop on the turn that reached the line stops the request too, and the card is ready with the reason", async () => {
    const { office, fake } = await makeOffice({ handoffAt: { scout: 100_000 } });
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
});
