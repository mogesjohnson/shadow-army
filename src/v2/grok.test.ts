import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import type { ChannelEvent } from "./channel.js";
import { CANCELLED_OUTCOME, GrokChannel, grokAgentFlags, grokArgs, grokNativeError, grokTurnUsage, MAX_BAD_LINES_IN_A_ROW, type GrokChannelOptions } from "./grok.js";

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
    expect(fake.spawned()[0]).toMatchObject({ args: ["--permission-mode", "plan", "agent", "--no-leader", "stdio"] });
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
      expect(grokArgs({ autonomy })).toEqual([...flags, "agent", "--no-leader", "stdio"]);
      const fake = fakeGrok({ autonomy, resumeSessionId: SESSION });
      await until(() => raws(fake.events, "resumed").length > 0);
      expect(fake.spawned()[0].args).toEqual([...flags, "agent", "--no-leader", "stdio"]);
      expect(fake.sent.find((frame) => frame.method === "session/load")!.params).toEqual({ sessionId: SESSION, cwd: tmpdir(), mcpServers: [], _meta: { rules: "Standing instructions.\nSecond line." } });
      expect(fake.sent.some((frame) => frame.method === "session/new")).toBe(false);
    });

  it.each(["supervised", "auto", "full"] as const)("puts %s autonomy's flags before the agent subcommand, which rejects them, and keeps the soldier out of a leader (CH-4)", (autonomy) => {
    const args = grokArgs({ autonomy, command: { file: "grok", args: ["--model", "grok-4"] } });
    const agent = args.indexOf("agent");
    // `grok agent` exits 2 on `--permission-mode` (grok 1.0.70 and 1.0.106); only `--no-leader` and `stdio` may follow it.
    expect(args.slice(agent + 1)).toEqual(["--no-leader", "stdio"]);
    expect(args.slice(0, 2)).toEqual(["--model", "grok-4"]);
    expect(args.slice(2, agent)).toEqual(grokAgentFlags(autonomy));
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

describe("grok approvals and stop (CH-6, CH-10, M2-AC2, M2-AC7)", () => {
  it("relays a permission request word for word and sends back only the owner's answer, unchanged", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send();
    fake.emit({ id: 0, method: "session/request_permission", params: { sessionId: SESSION, ...PERMISSION } });
    await until(() => ofType(fake.events, "approval").length > 0);
    const approval = ofType(fake.events, "approval")[0];
    expect(approval).toMatchObject({ request_id: "0", params: { sessionId: SESSION, ...PERMISSION } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.sent.filter((frame) => frame.id === 0)).toEqual([]);
    const owner = { outcome: { outcome: "selected", optionId: "reject-once" } };
    await fake.channel.respondApproval("0", owner);
    expect(fake.sent.find((frame) => frame.id === 0 && !frame.method)).toEqual({ jsonrpc: "2.0", id: 0, result: owner });
    await expect(fake.channel.respondApproval("0", owner)).rejects.toThrow(/no longer open/);
    fake.answer(id, "cancelled");
    await expect(pending).resolves.toMatchObject({ status: "interrupted" });
  });

  it("stops with session/cancel, answers the open request cancelled, and ends only at the prompt's cancelled answer", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send("write s6.txt");
    fake.emit({ id: 0, method: "session/request_permission", params: { sessionId: SESSION, ...PERMISSION } });
    await until(() => ofType(fake.events, "approval").length > 0);
    await fake.channel.interrupt();
    const after = fake.sent.slice(-2);
    expect(after).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION } }, { jsonrpc: "2.0", id: 0, result: CANCELLED_OUTCOME }]);
    expect(raws(fake.events, "approval_closed")).toEqual([{ type: "approval_closed", request_id: "0", reason: "stopped" }]);
    await expect(fake.channel.respondApproval("0", { outcome: { outcome: "selected", optionId: "allow-once" } })).rejects.toThrow(/no longer open/);
    expect(fake.sent.some((frame) => frame.result?.outcome?.optionId === "allow-once")).toBe(false);
    // Updates before the answer belong to the stopped turn; nothing new goes in until it has ended.
    fake.update("agent_message_chunk", chunk("partial"));
    await expect(fake.channel.send("next")).rejects.toThrow(/running turn/);
    let ended = false;
    void pending.then(() => { ended = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ended).toBe(false);
    fake.answer(id, "cancelled", { usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 0 } });
    await expect(pending).resolves.toMatchObject({ status: "interrupted", text: "partial" });
    const next = await fake.send("did you create s6.txt?");
    fake.update("agent_message_chunk", chunk("no"));
    fake.answer(next.id, "end_turn");
    await expect(next.pending).resolves.toMatchObject({ status: "completed", text: "no" });
  });

  it("answers cancelled at once a request the stopped turn still sends, without showing it (CH-6)", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send();
    await fake.channel.interrupt();
    fake.emit({ id: 9, method: "session/request_permission", params: { sessionId: SESSION, ...PERMISSION } });
    await until(() => fake.sent.some((frame) => frame.id === 9));
    expect(fake.sent.find((frame) => frame.id === 9)).toEqual({ jsonrpc: "2.0", id: 9, result: CANCELLED_OUTCOME });
    expect(ofType(fake.events, "approval")).toEqual([]);
    fake.answer(id, "cancelled");
    await expect(pending).resolves.toMatchObject({ status: "interrupted" });
  });

  it("never sends a message stopped while the session is still opening", async () => {
    const fake = fakeGrok();
    const pending = fake.channel.send("queued");
    await fake.channel.interrupt();
    await expect(pending).resolves.toMatchObject({ status: "interrupted", text: "" });
    expect(fake.sent.some((frame) => frame.method === "session/prompt" || frame.method === "session/cancel")).toBe(false);
  });

  it("ends the process tree when the stopped turn has not ended within its fallback (CH-10)", async () => {
    const fake = fakeGrok({ interruptTimeoutMs: 40 });
    const { pending } = await fake.send();
    await fake.channel.interrupt();
    await expect(pending).resolves.toMatchObject({ status: "interrupted", error: { kind: "transport", message: expect.stringMatching(/30 seconds/) } });
    expect(fake.closeChild).toHaveBeenCalledWith({ grace: false });
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ sessionId: SESSION, resumeFailed: false });
  });

  it("closes an open request as a stop does when the channel is closed, approving nothing (PO-7)", async () => {
    const fake = fakeGrok();
    const { pending } = await fake.send();
    fake.emit({ id: 7, method: "session/request_permission", params: { sessionId: SESSION, ...PERMISSION } });
    await until(() => ofType(fake.events, "approval").length > 0);
    await fake.channel.close();
    await until(() => fake.sent.some((frame) => frame.id === 7));
    expect(fake.sent.filter((frame) => frame.id === 7)).toEqual([{ jsonrpc: "2.0", id: 7, result: CANCELLED_OUTCOME }]);
    expect(fake.sent.some((frame) => frame.method === "session/cancel")).toBe(true);
    await expect(pending).resolves.toMatchObject({ status: "interrupted" });
    expect(fake.closeChild).toHaveBeenCalledWith({ grace: true });
  });

  it("records a request with no running turn and answers no other agent request but with an error", async () => {
    const fake = fakeGrok();
    await until(() => fake.sent.some((frame) => frame.method === "session/new"));
    fake.emit({ id: 3, method: "session/request_permission", params: { sessionId: SESSION, ...PERMISSION } });
    fake.emit({ id: 4, method: "fs/read_text_file", params: { sessionId: SESSION, path: "x" } });
    await until(() => fake.sent.some((frame) => frame.id === 4));
    expect(fake.sent.find((frame) => frame.id === 4)!.error).toMatchObject({ code: -32601 });
    expect(raws(fake.events, "request_ignored")[0]).toMatchObject({ request_id: "3", reason: "no running turn" });
    expect(fake.sent.some((frame) => frame.id === 3)).toBe(false);
  });
});

describe("grok errors and the stream (CH-8)", () => {
  it.each([
    [{ code: -32000, message: "Authentication required", data: "no auth method id provided" }, "login_needed"],
    [{ code: -32603, message: "Rate limit exceeded (429)" }, "rate_limit"],
    [{ code: -32603, message: "This model's maximum context length is 256000 tokens" }, "context_overflow"],
    [{ code: -32603, message: "internal error" }, "other"],
  ] as const)("maps %j to %s and keeps the message", (error, kind) => {
    expect(grokNativeError(error)).toMatchObject({ kind, message: expect.stringContaining(error.message) });
  });

  it.each(["failed to parse catalog input", "assign index 3", "server error"])("does not read %j as a login", (message) => {
    expect(grokNativeError({ code: -32000, message }).kind).toBe("other");
  });

  it("names a lost process's standard error and its kind (CH-8)", async () => {
    const fake = fakeGrok();
    const { pending } = await fake.send();
    fake.stderr.write("Error: not logged in. Run grok login.\n");
    fake.exit(1);
    await expect(pending).resolves.toMatchObject({ status: "interrupted", error: { kind: "login_needed", message: expect.stringMatching(/not logged in/) } });
  });

  it("ends the turn by a prompt answer written just before grok exits (PO-8)", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send();
    fake.update("agent_message_chunk", chunk("done"));
    fake.answer(id, "end_turn");
    fake.exit(0);
    await expect(pending).resolves.toMatchObject({ status: "completed", text: "done" });
  });

  it("fails a refused prompt with its kind, and the session goes on", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send();
    fake.emit({ id, error: { code: -32603, message: "Rate limit exceeded" } });
    await expect(pending).resolves.toMatchObject({ status: "failed", error: { kind: "rate_limit" } });
    const next = await fake.send("again");
    fake.answer(next.id, "max_tokens");
    await expect(next.pending).resolves.toMatchObject({ status: "failed", error: { message: expect.stringMatching(/max_tokens/) } });
  });

  it("marks a refusal and reports no usage when grok gives none", async () => {
    const fake = fakeGrok();
    const { pending, id } = await fake.send();
    fake.answer(id, "refusal");
    await expect(pending).resolves.toMatchObject({ status: "completed", refusal: true, usage: undefined });
    expect(grokTurnUsage({ usage: {} })).toBeUndefined();
    expect(grokTurnUsage({ usage: { inputTokens: 10, outputTokens: 2, costUsd: 0 } })).not.toHaveProperty("costUsd");
    expect(grokTurnUsage({ usage: { inputTokens: 10, cachedReadTokens: 50, outputTokens: 2 } })).toMatchObject({ inputTokens: 10, cachedInputTokens: 50, raw: { inputHoldsCached: false } });
  });

  it("reports an unparseable line, redacted, and treats too many in a row as a lost connection", async () => {
    const fake = fakeGrok();
    const { pending } = await fake.send();
    fake.stdout.write("not json Bearer sk-live-abcdef0123456789abcdef\n");
    await until(() => ofType(fake.events, "error").length > 0);
    expect(ofType(fake.events, "error")[0].message).toMatch(/unparseable/);
    expect(JSON.stringify(fake.events)).not.toContain("sk-live-abcdef0123456789abcdef");
    for (let i = 1; i < MAX_BAD_LINES_IN_A_ROW; i++) fake.stdout.write("garbage\n");
    await expect(pending).resolves.toMatchObject({ status: "interrupted", error: { kind: "transport", message: expect.stringMatching(/connection lost/) } });
  });

  it("ends a running turn when grok exits, naming the session to load (CH-9)", async () => {
    const fake = fakeGrok();
    const { pending } = await fake.send();
    fake.update("agent_message_chunk", chunk("half"));
    fake.exit(1);
    await expect(pending).resolves.toMatchObject({ status: "interrupted", text: "half", error: { kind: "transport" } });
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ sessionId: SESSION });
  });
});
