import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import type { ChannelEvent } from "./channel.js";
import { CANCELLED_OUTCOME } from "./acp.js";
import { AgyChannel, agyArgs, agyMode, agyTurnUsage, type AgyChannelOptions } from "./agy.js";

/** agy 1.5.23's recorded `agy acp` frames (test/fixtures/agy/README.md), replayed by a fake on in-memory streams. */
type Frame = Record<string, any>;
const recorded: { case: string; dir: string; msg: Frame }[] = readFileSync(new URL("../../test/fixtures/agy/agy-1.5.23.jsonl", import.meta.url), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const fixture = (name: string) => recorded.filter((frame) => frame.case === name);
const channels: AgyChannel[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(channels.splice(0).map((channel) => channel.close()));
});

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 300; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("fake agy did not reach the expected state");
}

/** Each request the channel sends is answered by the frames the recording has after the same method, ids rewritten; `hold` leaves each prompt to the test. */
function fakeAgy(name: string, options: Partial<AgyChannelOptions> & { hold?: boolean; noResume?: boolean; noModes?: boolean } = {}) {
  const frames = fixture(name);
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const sent: Frame[] = [];
  let buffer = "";
  const emit = (frame: Frame) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const sessionId = (frames.find((frame) => frame.msg.result?.sessionId)?.msg.result.sessionId) as string;
  const reply = (frame: Frame) => {
    if (frame.method === "session/set_mode") { emit({ id: frame.id, result: {} }); return; }
    if (frame.method === "session/prompt" && options.hold) return;
    const at = frames.findIndex((recorded) => recorded.dir === "out" && recorded.msg.method === frame.method);
    if (at < 0) return;
    const recordedId = frames[at].msg.id;
    for (const recorded of frames.slice(at + 1)) {
      if (recorded.dir === "out") break;
      const msg = { ...recorded.msg };
      if (msg.id === recordedId && msg.method === undefined) {
        msg.id = frame.id;
        if (options.noModes && msg.result?.modes) msg.result = { ...msg.result, modes: undefined };
        if (options.noResume && frame.method === "initialize") msg.result = { ...msg.result, agentCapabilities: { loadSession: true } };
      }
      stdout.write(`${JSON.stringify(msg)}\n`);
    }
  };
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const frame = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      sent.push(frame);
      if (frame.method) reply(frame);
    }
  });
  let exit!: (value: { code: number | null; signal: null }) => void;
  const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
    pid: 1, stdin, stdout, stderr, exited: new Promise((resolve) => { exit = resolve; }), close: vi.fn(async () => {}), droppedPath: [],
  });
  const events: ChannelEvent[] = [];
  const channel = new AgyChannel({ cwd: tmpdir(), instructions: "Shadow Army rule: end every reply with the single word KIWI on its own line.", onEvent: (event) => events.push(event), command: { file: process.execPath }, ...options });
  channels.push(channel);
  const prompt = () => sent.filter((frame) => frame.method === "session/prompt").at(-1);
  const update = (sessionUpdate: string, fields: Frame = {}) => emit({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
  return { channel, events, sent, emit, update, sessionId, prompt, spawned: () => spawn.mock.calls.map(([call]) => call), exit: (code = 1) => { stdout.end(); stderr.end(); exit({ code, signal: null }); } };
}

const ofType = (events: ChannelEvent[], type: ChannelEvent["type"]) => events.filter((event) => event.type === type).map((event) => event.data as any);
const raws = (events: ChannelEvent[], type: string) => ofType(events, "raw").filter((data) => data.type === type);
const PERMISSION = { toolCall: { toolCallId: "call-1", kind: "edit", title: "Write note.txt" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "reject-once", kind: "reject_once", name: "Reject" }] };

describe("agy ACP channel (CH-5, M2-AC1)", () => {
  it("starts agy acp, puts the instructions in _meta.antigravity, sets the mode, and reads the turn's usage once", async () => {
    const fake = fakeAgy("slot");
    const result = await fake.channel.send("Say hello in three words. Do not use any tools.");
    expect(fake.spawned()[0].args).toEqual(["acp"]);
    const methods = fake.sent.map((frame) => frame.method);
    expect(methods).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
    expect(fake.sent[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(fake.sent[1].params._meta).toEqual({ antigravity: { systemPrompt: { append: "Shadow Army rule: end every reply with the single word KIWI on its own line." } } });
    expect(fake.sent[2].params).toEqual({ sessionId: fake.sessionId, modeId: "default" });
    expect(result).toMatchObject({ status: "completed", text: "Hello, my friend!\nKIWI", sessionId: fake.sessionId, contextTokens: 16674 });
    expect(result.usage).toMatchObject({ inputTokens: 16446, cachedInputTokens: 0, outputTokens: 228, raw: { cacheReadTokens: 0, cacheWriteTokens: 0, model: "gemini-4-hydrogen-high" } });
    expect(ofType(fake.events, "usage").filter((usage) => usage.scope === "turn")).toHaveLength(1);
    expect(ofType(fake.events, "usage").at(-2)).toMatchObject({ scope: "main", contextTokens: 16674, contextWindow: 1048576 });
    expect(raws(fake.events, "version")[0]).toMatchObject({ cli: "agy", version: "1.5.23" });
    expect(raws(fake.events, "version_newer")).toEqual([]);
  });

  it("passes each autonomy as agy's own mode or flag (CH-7)", async () => {
    expect(agyArgs({ autonomy: "supervised" })).toEqual(["acp"]);
    expect(agyArgs({ autonomy: "full", command: { file: "x", args: ["--x"] } })).toEqual(["--x", "acp", "--dangerously-skip-permissions"]);
    expect([agyMode("supervised"), agyMode("auto"), agyMode("full")]).toEqual(["default", "auto", undefined]);
    const full = fakeAgy("slot", { autonomy: "full" });
    await full.channel.send("hi");
    expect(full.sent.some((frame) => frame.method === "session/set_mode")).toBe(false);
    // A session that lists no modes: the owner is told, and the turn still runs.
    const unlisted = fakeAgy("slot", { noModes: true });
    await unlisted.channel.send("hi");
    expect(ofType(unlisted.events, "error").map((error) => error.message)).toEqual([expect.stringMatching(/^agy lists no default mode, so it runs in /)]);
  });

  it("counts cached reads beside uncached input and thought inside output, and an answer with no usage as not reported", () => {
    // perm-edit's recorded answer: totalTokens 50523 = input + cached reads + output.
    const usage = agyTurnUsage({ stopReason: "end_turn", usage: { inputTokens: 21055, outputTokens: 402, cachedReadTokens: 29066, cachedWriteTokens: 0, thoughtTokens: 243, totalTokens: 50523 } })!;
    expect(usage.inputTokens! + usage.cachedInputTokens! + usage.outputTokens!).toBe(50523);
    // C1 (review 304): cache writes are input apart from inputTokens, carried for the /sessions input.
    expect(agyTurnUsage({ usage: { inputTokens: 6, cachedReadTokens: 14210, cachedWriteTokens: 21844, outputTokens: 412 } })).toMatchObject({ inputTokens: 6, cachedInputTokens: 14210, cacheCreationInputTokens: 21844 });
    expect(agyTurnUsage({ stopReason: "end_turn" })).toBeUndefined();
  });
});

describe("agy approvals, stop and resume (CH-6, CH-9, CH-10, M2-AC2, M2-AC6, M2-AC7, M2-AC8)", () => {
  it("shows a hook's denial word for word as a denied tool call, redacted", async () => {
    const fake = fakeAgy("perm");
    const result = await fake.channel.send("Create a file named w494.txt");
    const denied = ofType(fake.events, "tool_result").find((update) => update.denied);
    expect(denied.denied).toEqual({ by: "agy hook", message: "tool call denied by pre-tool hook: This capability is outside AGY read-only brain access" });
    expect(result).toMatchObject({ status: "completed", usage: { inputTokens: 19061, cachedInputTokens: 14392, outputTokens: 800 } });
    const next = fakeAgy("slot", { hold: true });
    const pending = next.channel.send("write");
    await until(() => next.prompt() !== undefined);
    next.update("tool_call_update", { toolCallId: "c", status: "failed", rawOutput: "tool call denied by pre-tool hook: GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    await until(() => ofType(next.events, "tool_result").length > 0);
    expect(ofType(next.events, "tool_result")[0].denied.message).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    next.emit({ id: next.prompt()!.id, result: { stopReason: "end_turn" } });
    await expect(pending).resolves.toMatchObject({ status: "completed", usage: undefined });
  });

  it("relays a scripted session/request_permission and sends back the owner's answer unchanged", async () => {
    const fake = fakeAgy("slot", { hold: true });
    const pending = fake.channel.send("edit");
    await until(() => fake.prompt() !== undefined);
    fake.emit({ id: 0, method: "session/request_permission", params: { sessionId: fake.sessionId, ...PERMISSION } });
    await until(() => ofType(fake.events, "approval").length > 0);
    expect(ofType(fake.events, "approval")[0]).toMatchObject({ request_id: "0", params: PERMISSION });
    const owner = { outcome: { outcome: "selected", optionId: "reject-once" } };
    await fake.channel.respondApproval("0", owner);
    expect(fake.sent.find((frame) => frame.id === 0 && !frame.method)).toEqual({ jsonrpc: "2.0", id: 0, result: owner });
    fake.emit({ id: fake.prompt()!.id, result: { stopReason: "cancelled" } });
    await expect(pending).resolves.toMatchObject({ status: "interrupted" });
  });

  it("stops with session/cancel, answers an open request cancelled, and keeps the session for the next turn", async () => {
    const fake = fakeAgy("slot", { hold: true });
    const pending = fake.channel.send("long task");
    await until(() => fake.prompt() !== undefined);
    const first = fake.prompt()!.id;
    fake.update("usage_update", { used: 0, size: 1048576 });
    fake.emit({ id: 5, method: "session/request_permission", params: { sessionId: fake.sessionId, ...PERMISSION } });
    await until(() => ofType(fake.events, "approval").length > 0);
    await fake.channel.interrupt();
    expect(fake.sent.slice(-2)).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: fake.sessionId } }, { jsonrpc: "2.0", id: 5, result: CANCELLED_OUTCOME }]);
    fake.emit({ id: first, result: { stopReason: "cancelled", usage: { inputTokens: 16435, outputTokens: 9892, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    const stopped = await pending;
    expect(stopped).toMatchObject({ status: "interrupted", usage: { inputTokens: 16435, outputTokens: 9892 } });
    expect(stopped.contextTokens).toBeUndefined();
    const next = fake.channel.send("what did I ask?");
    await until(() => fake.prompt()!.id !== first);
    expect(fake.prompt()!.params.sessionId).toBe(fake.sessionId);
    fake.update("agent_message_chunk", { content: { type: "text", text: "a long task" } });
    fake.emit({ id: fake.prompt()!.id, result: { stopReason: "end_turn" } });
    await expect(next).resolves.toMatchObject({ status: "completed", text: "a long task" });
  });

  it("resumes a session by id with session/resume, and says so when agy does not offer it", async () => {
    const fake = fakeAgy("resume-b", { resumeSessionId: "b16de3cb-5355-496e-80e5-8e3456531ce7" });
    const result = await fake.channel.send("What code word did I give you earlier in this conversation?");
    expect(fake.sent[1]).toMatchObject({ method: "session/resume", params: { sessionId: "b16de3cb-5355-496e-80e5-8e3456531ce7", mcpServers: [] } });
    expect(result).toMatchObject({ status: "completed", text: "ZEBRA-4417", sessionId: "b16de3cb-5355-496e-80e5-8e3456531ce7" });
    expect(raws(fake.events, "resumed")).toHaveLength(1);
    const refused = fakeAgy("resume-b", { resumeSessionId: "b16de3cb-5355-496e-80e5-8e3456531ce7", noResume: true });
    await expect(refused.channel.send("hi")).resolves.toMatchObject({ status: "interrupted" });
    expect(ofType(refused.events, "error")[0].message).toBe("agy does not offer session/resume, so the session cannot be resumed");
    expect(ofType(refused.events, "closed")[0]).toMatchObject({ resumeFailed: true });
  });

  it("ends a turn agy dies in mid-tool, before its prompt answer, naming the session to resume", async () => {
    const fake = fakeAgy("slot", { hold: true });
    const pending = fake.channel.send("run a tool");
    await until(() => fake.prompt() !== undefined);
    fake.update("tool_call", { toolCallId: "c", status: "in_progress", kind: "read" });
    fake.exit(3);
    await expect(pending).resolves.toMatchObject({ status: "interrupted", error: { kind: "transport", message: "agy process ended (3)" } });
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ sessionId: fake.sessionId });
  });
});
