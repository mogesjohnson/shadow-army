import { describe, expect, it, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import type { ChannelEvent, ChannelOptions, NativeChannel, TurnResult } from "./channel.js";
import { PostOffice, type OfficeEvent, type OfficeOptions } from "./postOffice.js";
import { credential } from "./fixture-main.testutil.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";

useOfficeHooks();
// Each test opens a soldier on a real repository and snapshot: about 1 s to make the office and 3 s to open on a loaded machine.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 30_000 });

const roster = makeRoster({ scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false } });

/** One turn of a fake claude: the events it emits, then its result (by default completed, its text the message's). */
type Turn = (emit: (event: ChannelEvent) => void, text: string) => Promise<Partial<TurnResult> | void> | Partial<TurnResult> | void;
interface Fake { turns: Turn[]; sent: string[]; channels: number }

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
  const fake: Fake = { turns: [], sent: [], channels: 0 };
  const events: OfficeEvent[] = [];
  const channelFactory = (channel: ChannelOptions): NativeChannel => {
    fake.channels++;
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
    fake.turns.push(emitting(streamStart("msg_A", 120_000), streamStart("msg_B", 165_000), assistant("msg_A", 142_000)));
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
