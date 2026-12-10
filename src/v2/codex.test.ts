import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import type { ChannelEvent, NativeError, TurnUsage } from "./channel.js";
import { CodexChannel, codexNativeError, codexThreadAccess, codexTurnShare, MAX_BAD_LINES_IN_A_ROW, type CodexChannelOptions } from "./codex.js";

/**
 * Hand-written frames shaped like codex 0.172.0's real ones (spike S6, `codex app-server`), not a recorded fixture:
 * test/fixtures/codex/README.md says what the recorded one must hold. The app-server is a fake on in-memory streams.
 */
const THREAD = "01a24852-b536-7a52-8109-8f4b03de8412";
type Frame = Record<string, any>;
const channels: CodexChannel[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(channels.splice(0).map((channel) => channel.close()));
});

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 300; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("fake codex did not reach the expected state");
}

function fakeServer(options: Partial<CodexChannelOptions> & { cliVersion?: string; reported?: Frame } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const sent: Frame[] = [];
  let turns = 0;
  let buffer = "";
  const emit = (frame: Frame) => stdout.write(`${JSON.stringify(frame)}\n`);
  const reply = (id: unknown, result: Frame) => emit({ id, result });
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const frame = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      sent.push(frame);
      if (frame.method === "initialize") reply(frame.id, { userAgent: "shadow_army/0.172.0 (Windows 10.0.26300; x86_64)", platformOs: "windows" });
      if (frame.method === "thread/start" || frame.method === "thread/resume") {
        reply(frame.id, { thread: { id: frame.params.threadId ?? THREAD, cliVersion: options.cliVersion ?? "0.172.0", status: { type: "idle" } }, model: frame.params.model, ...(options.reported ?? {}) });
      }
      if (frame.method === "turn/start") reply(frame.id, { turn: { id: `turn-${++turns}`, items: [], status: "inProgress", error: null } });
      if (frame.method === "turn/interrupt") reply(frame.id, {});
    }
  });
  const closeChild = vi.fn(async (_options?: { grace?: boolean }) => {});
  let exit!: (value: { code: number | null; signal: null }) => void;
  const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
    pid: 1, stdin, stdout, stderr, exited: new Promise((resolve) => { exit = resolve; }), close: closeChild, droppedPath: [],
  });
  const events: ChannelEvent[] = [];
  const channel = new CodexChannel({ cwd: tmpdir(), model: "gpt-test", instructions: "Standing instructions.\nSecond line.", onEvent: (event) => events.push(event), command: { file: process.execPath }, ...options });
  channels.push(channel);
  const methods = () => sent.map((frame) => frame.method ?? `answer ${frame.id}`);
  const send = async (text = "hello") => {
    const pending = channel.send(text);
    await until(() => sent.some((frame) => frame.method === "turn/start" && frame.params.input[0].text === text));
    const turnId = `turn-${turns}`;
    return { pending, turnId };
  };
  const note = (method: string, params: Frame) => emit({ method, params: { threadId: THREAD, ...params } });
  const usage = (turnId: string, total: Frame, last: Frame = total) => note("thread/tokenUsage/updated", { turnId, tokenUsage: { total, last, modelContextWindow: 475000 } });
  const completed = (turnId: string, status: string, error: Frame | null = null) => note("turn/completed", { turn: { id: turnId, items: [], status, error } });
  return { channel, events, sent, methods, send, emit, note, usage, completed, closeChild, stderr, stdout, exit: (code = 1) => { stdout.end(); stderr.end(); exit({ code, signal: null }); }, spawned: () => spawn.mock.calls.map(([options]) => options) };
}

const breakdown = (input: number, cached: number, output: number, reasoning = 0) => ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: reasoning });
const ofType = (events: ChannelEvent[], type: ChannelEvent["type"]) => events.filter((event) => event.type === type).map((event) => event.data as any);

describe("codex app-server channel (CH-3)", () => {
  it("starts one app-server and a thread with codex's own prompt and the appended instructions", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    expect(fake.spawned()[0]).toMatchObject({ args: ["app-server"] });
    expect(fake.methods().slice(0, 4)).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    const start = fake.sent.find((frame) => frame.method === "thread/start")!.params;
    expect(start).toEqual({ cwd: tmpdir(), model: "gpt-test", sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user", developerInstructions: "Standing instructions.\nSecond line." });
    expect(start).not.toHaveProperty("baseInstructions");
    expect(fake.sent.find((frame) => frame.method === "turn/start")!.params).toEqual({ threadId: THREAD, input: [{ type: "text", text: "hello", text_elements: [] }] });
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ status: "completed", sessionId: THREAD });
  });

  it.each([["supervised", "read-only", "on-request", "user"], ["auto", "workspace-write", "on-request", "auto_review"], ["full", "danger-full-access", "never", "user"]] as const)(
    "passes %s autonomy's sandbox and approvals on start and on resume (CH-7, CH-9)", async (autonomy, sandbox, approvalPolicy, approvalsReviewer) => {
      expect(codexThreadAccess(autonomy)).toEqual({ sandbox, approvalPolicy, approvalsReviewer });
      const fake = fakeServer({ autonomy, resumeThreadId: THREAD });
      await until(() => fake.sent.some((frame) => frame.method === "thread/resume"));
      expect(fake.sent.find((frame) => frame.method === "thread/resume")!.params).toMatchObject({ threadId: THREAD, sandbox, approvalPolicy, approvalsReviewer, developerInstructions: "Standing instructions.\nSecond line." });
      await until(() => fake.events.some((event) => (event.data as Frame).type === "resumed"));
    });

  it("reports a mode codex says it runs in that differs from the one passed (CH-7)", async () => {
    const fake = fakeServer({ reported: { sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never", approvalsReviewer: "user" } });
    await until(() => ofType(fake.events, "error").length > 0);
    expect(ofType(fake.events, "error")[0].message).toMatch(/danger.*read-only.*autonomy supervised/i);
  });

  it("streams the reply and ends the turn at turn/completed", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.note("item/started", { turnId, item: { type: "agentMessage", id: "msg-1", text: "" } });
    fake.note("item/agentMessage/delta", { turnId, itemId: "msg-1", delta: "Hel" });
    fake.note("item/agentMessage/delta", { turnId, itemId: "msg-1", delta: "lo" });
    fake.note("item/completed", { turnId, item: { type: "agentMessage", id: "msg-1", text: "Hello" } });
    fake.note("item/started", { turnId, item: { type: "commandExecution", id: "exec-1", command: "ls" } });
    fake.note("item/completed", { turnId, item: { type: "commandExecution", id: "exec-1", command: "ls", exitCode: 0 } });
    fake.note("item/completed", { turnId, item: { type: "agentMessage", id: "msg-2", text: "Done." } });
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ status: "completed", text: "Hello\n\nDone." });
    expect(ofType(fake.events, "text")).toEqual(["Hel", "lo", "Done."]);
    expect(ofType(fake.events, "tool_call")).toEqual([expect.objectContaining({ id: "exec-1" })]);
    expect(ofType(fake.events, "tool_result")).toEqual([expect.objectContaining({ exitCode: 0 })]);
  });
});

describe("codex usage (CH-3, section 5.1)", () => {
  it("counts each turn as its running total less the one before it, cached input and reasoning once", async () => {
    const fake = fakeServer();
    const first = await fake.send("one");
    // Two model requests in one turn: `last` is each request's, `total` the thread's running total.
    fake.usage(first.turnId, breakdown(1000, 400, 50, 10), breakdown(1000, 400, 50, 10));
    fake.usage(first.turnId, breakdown(2200, 1300, 80, 10), breakdown(1200, 900, 30, 0));
    fake.completed(first.turnId, "completed");
    const one = await first.pending;
    expect(one.usage).toMatchObject({ inputTokens: 2200, cachedInputTokens: 1300, outputTokens: 80 } satisfies Partial<TurnUsage>);
    expect(one.contextTokens).toBe(1230);
    const second = await fake.send("two");
    fake.usage(second.turnId, breakdown(3700, 2500, 100, 20), breakdown(1500, 1200, 20, 10));
    fake.completed(second.turnId, "completed");
    const two = await second.pending;
    expect(two.usage).toMatchObject({ inputTokens: 1500, cachedInputTokens: 1200, outputTokens: 20, raw: { source: "total_less_baseline", share: { reasoningOutputTokens: 10 } } });
    // Section 5.1's measure: input plus output. Cached input sits inside input and reasoning inside output.
    expect(two.usage!.inputTokens! + two.usage!.outputTokens!).toBe(1520);
    expect(ofType(fake.events, "usage").filter((usage) => usage.scope === "turn").at(-1)).toMatchObject({ contextWindow: 475000 });
  });

  it("sums the turn's own `last` figures when the total before a resumed thread's first turn is unknown", () => {
    expect(codexTurnShare(undefined, breakdown(9000, 0, 90), [breakdown(100, 50, 5), breakdown(200, 150, 7)])).toEqual({ share: breakdown(300, 200, 12), source: "sum_of_last" });
    // A total that went down started over: the sum of `last` again, never a negative share.
    expect(codexTurnShare(breakdown(500, 0, 5), breakdown(100, 0, 1), [breakdown(100, 0, 1)])?.source).toBe("sum_of_last");
    expect(codexTurnShare(breakdown(0, 0, 0), undefined, [])).toBeUndefined();
  });

  it("keeps another thread's usage out of the turn and off the meter", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.emit({ method: "thread/tokenUsage/updated", params: { threadId: "subagent-thread", turnId: "other", tokenUsage: { total: breakdown(5000, 0, 5), last: breakdown(5000, 0, 5) } } });
    fake.usage(turnId, breakdown(100, 0, 10));
    fake.completed(turnId, "completed");
    expect((await pending).usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    expect(ofType(fake.events, "usage").map((usage) => usage.scope)).toEqual(["auxiliary", "main", "turn"]);
  });
});

