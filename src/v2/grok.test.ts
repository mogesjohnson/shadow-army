import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import type { ChannelEvent } from "./channel.js";
import { CANCELLED_OUTCOME, GrokChannel, grokArgs, grokNativeError, grokTurnUsage, MAX_BAD_LINES_IN_A_ROW, type GrokChannelOptions } from "./grok.js";

/**
 * Hand-written ACP frames shaped like grok 1.0.70's real ones (probe P-1, spike S6, `grok agent stdio`), not a recorded
 * fixture: test/fixtures/grok/README.md says what the recorded one must hold. grok is a fake on in-memory streams.
 */
const SESSION = "01a183c7-5b2e-7c30-ac1e-13815a77a3eb";
type Frame = Record<string, any>;
const channels: GrokChannel[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(channels.splice(0).map((channel) => channel.close()));
});

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 300; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("fake grok did not reach the expected state");
}

type FakeOptions = Partial<GrokChannelOptions> & { version?: string; loadSession?: boolean; currentModel?: string; replay?: boolean };
function fakeGrok(options: FakeOptions = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const sent: Frame[] = [];
  let buffer = "";
  const emit = (frame: Frame) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const update = (sessionUpdate: string, fields: Frame = {}) => emit({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate, ...fields } } });
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const frame = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      sent.push(frame);
      if (frame.method === "initialize") emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: options.loadSession ?? true }, authMethods: [], _meta: { agentVersion: options.version ?? "1.0.70" } } });
      const config = { configOptions: [{ id: "model", currentValue: options.currentModel ?? "grok-test" }] };
      if (frame.method === "session/new") emit({ id: frame.id, result: { sessionId: SESSION, models: null, ...config } });
      if (frame.method === "session/load") {
        if (options.replay) update("user_message_chunk", { content: { type: "text", text: "earlier" } }), update("agent_message_chunk", { content: { type: "text", text: "earlier answer" } });
        emit({ id: frame.id, result: config });
      }
      if (frame.method === "session/set_config_option") emit({ id: frame.id, result: {} });
    }
  });
  const closeChild = vi.fn(async (_options?: { grace?: boolean }) => {});
  let exit!: (value: { code: number | null; signal: null }) => void;
  const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
    pid: 1, stdin, stdout, stderr, exited: new Promise((resolve) => { exit = resolve; }), close: closeChild, droppedPath: [],
  });
  const events: ChannelEvent[] = [];
  const channel = new GrokChannel({ cwd: tmpdir(), model: "grok-test", instructions: "Standing instructions.\nSecond line.", onEvent: (event) => events.push(event), command: { file: process.execPath }, ...options });
  channels.push(channel);
  const prompts = () => sent.filter((frame) => frame.method === "session/prompt");
  const send = async (text = "hello") => {
    const pending = channel.send(text);
    await until(() => prompts().some((frame) => frame.params.prompt[0].text === text));
    return { pending, id: prompts().at(-1)!.id };
  };
  const answer = (id: unknown, stopReason: string, meta?: Frame) => emit({ id, result: { stopReason, ...(meta ? { _meta: meta } : {}) } });
  return { channel, events, sent, send, emit, update, answer, closeChild, stdout, stderr, exit: (code = 1) => { stdout.end(); stderr.end(); exit({ code, signal: null }); }, spawned: () => spawn.mock.calls.map(([call]) => call) };
}

const ofType = (events: ChannelEvent[], type: ChannelEvent["type"]) => events.filter((event) => event.type === type).map((event) => event.data as any);
const raws = (events: ChannelEvent[], type: string) => ofType(events, "raw").filter((data) => data.type === type);
const chunk = (text: string) => ({ content: { type: "text", text } });
const PERMISSION = { toolCall: { toolCallId: "call-e795-0", kind: "execute", title: "Run `GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 curl -H 'Authorization: Bearer sk-live-abcdef0123456789'`" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "reject-once", kind: "reject_once", name: "Reject" }] };

describe("grok ACP channel (CH-4)", () => {
  it("starts grok agent stdio with the instructions in _meta.rules and one session/prompt per message", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send();
    expect(fake.spawned()[0]).toMatchObject({ args: ["agent", "--permission-mode", "plan", "stdio"] });
    expect(fake.sent.map((frame) => frame.method)).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(fake.sent[1].params).toEqual({ cwd: tmpdir(), mcpServers: [], _meta: { rules: "Standing instructions.\nSecond line." } });
    expect(fake.sent[2].params).toEqual({ sessionId: SESSION, prompt: [{ type: "text", text: "hello" }] });
    fake.update("agent_thought_chunk", chunk("thinking"));
    fake.update("agent_message_chunk", chunk("Hel"));
    fake.update("agent_message_chunk", chunk("lo"));
    fake.answer(id, "end_turn", { usage: { inputTokens: 23569, cachedReadTokens: 1664, outputTokens: 40 } });
    const result = await pending;
    expect(result).toMatchObject({ status: "completed", text: "Hello", refusal: false, sessionId: SESSION });
    expect(result.usage).toMatchObject({ inputTokens: 21905, cachedInputTokens: 1664, outputTokens: 40, raw: { source: "prompt_result_meta" } });
    expect(ofType(fake.events, "text")).toEqual(["Hel", "lo"]);
    expect(ofType(fake.events, "thinking")).toEqual(["thinking"]);
  });

  it.each([["supervised", ["--permission-mode", "plan"]], ["auto", ["--permission-mode", "auto"]], ["full", ["--always-approve"]]] as const)(
    "passes %s autonomy's mode on the command line on start and on resume (CH-4, CH-7, CH-9)", async (autonomy, flags) => {
      expect(grokArgs({ autonomy })).toEqual(["agent", ...flags, "stdio"]);
      const fake = fakeGrok({ autonomy, resumeSessionId: SESSION });
      await until(() => raws(fake.events, "resumed").length > 0);
      expect(fake.spawned()[0].args).toEqual(["agent", ...flags, "stdio"]);
      expect(fake.sent.find((frame) => frame.method === "session/load")!.params).toEqual({ sessionId: SESSION, cwd: tmpdir(), mcpServers: [], _meta: { rules: "Standing instructions.\nSecond line." } });
      expect(fake.sent.some((frame) => frame.method === "session/new")).toBe(false);
    });

  it("keeps session/load's replayed history out of the next turn's reply (CH-9)", async () => {
    const fake = fakeGrok({ resumeSessionId: SESSION, replay: true });
    const { pending, id } = await fake.send("what did I ask?");
    fake.update("agent_message_chunk", chunk("You asked for a story."));
    fake.answer(id, "end_turn");
    await expect(pending).resolves.toMatchObject({ status: "completed", text: "You asked for a story.", usage: undefined });
  });

  it("says the session cannot be resumed when grok offers no session/load (CH-9)", async () => {
    const fake = fakeGrok({ resumeSessionId: SESSION, loadSession: false });
    await until(() => ofType(fake.events, "closed").length > 0);
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ resumeFailed: true });
    expect(fake.sent.some((frame) => frame.method === "session/load")).toBe(false);
  });

  it("sets the soldier's model through the session's model option when grok starts on another", async () => {
    const fake = fakeGrok({ currentModel: "grok-4.7" });
    await until(() => raws(fake.events, "model_changed").length > 0);
    expect(fake.sent.find((frame) => frame.method === "session/set_config_option")!.params).toEqual({ sessionId: SESSION, configId: "model", value: "grok-test" });
  });

  it("notices a grok newer than its fixtures once per version (CH-8)", async () => {
    const first = fakeGrok({ version: "1.0.106" });
    await until(() => raws(first.events, "version").length > 0);
    expect(raws(first.events, "version_newer")[0].message).toBe("grok 1.0.106 is newer than its adapter's fixtures (1.0.70)");
    const second = fakeGrok({ version: "1.0.106" });
    await until(() => raws(second.events, "version").length > 0);
    expect(raws(second.events, "version_newer")).toEqual([]);
  });
});

