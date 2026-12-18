import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import { CANNOT_LIST, type ChannelEvent, type NativeError, type TurnUsage } from "./channel.js";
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

function fakeServer(options: Partial<CodexChannelOptions> & { cliVersion?: string; serverVersion?: string; reported?: Frame; refuseResume?: boolean; silentResume?: boolean; beforeTurn?: Frame } = {}) {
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
      if (frame.method === "initialize") reply(frame.id, { userAgent: `shadow_army/${options.serverVersion ?? "0.172.0"} (Windows 10.0.26300; x86_64)`, platformOs: "windows" });
      if (frame.method === "thread/resume" && options.silentResume) continue;
      if (frame.method === "thread/resume" && options.refuseResume) emit({ id: frame.id, error: { code: -32600, message: `no rollout found for thread id ${frame.params.threadId}` } });
      else if (frame.method === "thread/start" || frame.method === "thread/resume") {
        reply(frame.id, { thread: { id: frame.params.threadId ?? THREAD, cliVersion: options.cliVersion ?? "0.172.0", status: { type: "idle" } }, model: frame.params.model, ...(options.reported ?? {}) });
      }
      if (frame.method === "turn/start" && options.beforeTurn) emit(options.beforeTurn);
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

  it("reports an incomplete listing with the shared reason where the driver can't list", async () => {
    const fake = fakeServer();
    expect(await fake.channel.list()).toEqual({ status: "incomplete", reason: CANNOT_LIST, lastVerified: [] });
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
    expect(one.usage).toMatchObject({ inputTokens: 900, cachedInputTokens: 1300, outputTokens: 80 } satisfies Partial<TurnUsage>);
    expect(one.contextTokens).toBe(1230);
    const second = await fake.send("two");
    fake.usage(second.turnId, breakdown(3700, 2500, 100, 20), breakdown(1500, 1200, 20, 10));
    fake.completed(second.turnId, "completed");
    const two = await second.pending;
    expect(two.usage).toMatchObject({ inputTokens: 300, cachedInputTokens: 1200, outputTokens: 20, raw: { source: "total_less_baseline", share: { reasoningOutputTokens: 10 } } });
    // Section 5.1's measure: uncached plus cached input plus output, each once; reasoning sits inside output.
    expect(two.usage!.inputTokens! + two.usage!.cachedInputTokens! + two.usage!.outputTokens!).toBe(1520);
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
    expect((await pending).usage).toMatchObject({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 });
    expect(ofType(fake.events, "usage").map((usage) => usage.scope)).toEqual(["auxiliary", "main", "turn"]);
  });
});

describe("codex stop (CH-10) and approvals (CH-6)", () => {
  const approval = (turnId: string, id = 0) => ({ method: "item/commandExecution/requestApproval", id, params: { kind: "command", threadId: THREAD, turnId, itemId: "exec-1", reason: "May I run the requested shell command?", command: "echo hi > s6.txt" } });

  it("relays a request word for word and sends the owner's answer back unchanged", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.emit(approval(turnId));
    await until(() => ofType(fake.events, "approval").length === 1);
    const card = ofType(fake.events, "approval")[0];
    expect(card).toEqual({ ...approval(turnId), request_id: "0" });
    await expect(fake.channel.respondApproval("0", "yes")).rejects.toThrow(/native result object/);
    await fake.channel.respondApproval("0", { decision: "acceptForSession" });
    await until(() => fake.sent.some((frame) => frame.id === 0));
    expect(fake.sent.find((frame) => frame.id === 0)).toEqual({ id: 0, result: { decision: "acceptForSession" } });
    await expect(fake.channel.respondApproval("0", { decision: "accept" })).rejects.toThrow(/no longer open/);
    fake.completed(turnId, "completed");
    await pending;
  });

  it("stops with turn/interrupt, keeps what came before turn/completed, and closes the open request without an answer", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.note("item/agentMessage/delta", { turnId, itemId: "msg-1", delta: "Once upon" });
    fake.emit(approval(turnId));
    await until(() => ofType(fake.events, "approval").length === 1);
    await fake.channel.interrupt();
    expect(fake.sent.find((frame) => frame.method === "turn/interrupt")!.params).toEqual({ threadId: THREAD, turnId });
    expect(ofType(fake.events, "raw")).toContainEqual({ type: "approval_closed", request_id: "0", reason: "stopped" });
    await expect(fake.channel.respondApproval("0", { decision: "accept" })).rejects.toThrow(/no longer open/);
    // Still the stopped turn's until its end event.
    fake.note("item/agentMessage/delta", { turnId, itemId: "msg-1", delta: " a time" });
    fake.usage(turnId, breakdown(800, 0, 40));
    // S6: `serverRequest/resolved` for the open request comes in the same ms as `turn/completed`, after it.
    fake.completed(turnId, "interrupted");
    fake.note("serverRequest/resolved", { requestId: 0 });
    await expect(pending).resolves.toMatchObject({ status: "interrupted", text: "Once upon a time", usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 40 } });
    expect(fake.sent.some((frame) => frame.id === 0 && !frame.method)).toBe(false);
    // The session stays open, and the next message has the thread's history.
    const next = await fake.send("what did I ask?");
    fake.completed(next.turnId, "completed");
    await expect(next.pending).resolves.toMatchObject({ status: "completed", sessionId: THREAD });
    expect(ofType(fake.events, "closed")).toEqual([]);
  });

  it("ends a stopped turn that had already finished as completed", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    await fake.channel.interrupt();
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ status: "completed" });
  });

  it("ends codex's process tree when the turn has not ended 30 s after the stop, naming the thread to resume", async () => {
    const fake = fakeServer({ interruptTimeoutMs: 30 });
    const { pending } = await fake.send();
    await fake.channel.interrupt();
    await expect(pending).resolves.toMatchObject({ status: "interrupted", sessionId: THREAD, error: { kind: "transport", message: "codex did not end the turn within 30 seconds of stop" } });
    expect(fake.closeChild).toHaveBeenCalledWith({ grace: false });
    await until(() => ofType(fake.events, "closed").length === 1);
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ sessionId: THREAD, containmentStopped: true });
  });

  it("shows the owner a file change's diff word for word with its approval request (M2-AC2)", async () => {
    const fake = fakeServer();
    const { turnId } = await fake.send("edit the README");
    const changes = [{ path: "README.md", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-# Old\n+# New title\n" }];
    fake.note("item/started", { turnId, item: { type: "fileChange", id: "patch-1", changes, status: "inProgress" } });
    const request = { method: "item/fileChange/requestApproval", id: 5, params: { threadId: THREAD, turnId, itemId: "patch-1", reason: null, grantRoot: null } };
    fake.emit(request);
    await until(() => ofType(fake.events, "approval").length === 1);
    expect(ofType(fake.events, "approval")[0]).toEqual({ ...request, request_id: "5", changes });
    await fake.channel.respondApproval("5", { decision: "accept" });
    await until(() => fake.sent.some((frame) => frame.id === 5));
    expect(fake.sent.find((frame) => frame.id === 5)).toEqual({ id: 5, result: { decision: "accept" } });
  });

  it("relays a subagent thread's request during the running turn", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.emit({ ...approval("sub-turn", 3), params: { ...approval("sub-turn", 3).params, threadId: "subagent-thread" } });
    await until(() => ofType(fake.events, "approval").length === 1);
    fake.completed(turnId, "completed");
    await pending;
  });

  it("does not relay a request that comes after the stop", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    await fake.channel.interrupt();
    fake.emit(approval(turnId, 7));
    fake.completed(turnId, "interrupted");
    await pending;
    expect(ofType(fake.events, "approval")).toEqual([]);
  });
});

describe("codex errors (CH-8, M2-AC10)", () => {
  it.each([
    ["rate_limit", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null }],
    ["context_overflow", { message: "Your input exceeds the context window.", codexErrorInfo: "contextWindowExceeded", additionalDetails: null }],
  ] as const)("ends a turn codex failed by itself with the %s error word for word, once", async (kind, error) => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.note("item/completed", { turnId, item: { type: "fileChange", id: "patch-1", changes: [{ path: "a.txt" }] } });
    fake.note("error", { turnId, error, willRetry: false });
    fake.completed(turnId, "failed", { message: "turn failed", codexErrorInfo: "other", additionalDetails: null });
    await expect(pending).resolves.toMatchObject({ status: "failed", error: { kind, message: error.message } satisfies NativeError });
    // An end event or an error read afterwards changes nothing.
    fake.note("error", { turnId, error, willRetry: false });
    fake.completed(turnId, "completed");
    await until(() => ofType(fake.events, "raw").filter((frame) => frame.method === "turn/completed").length === 2);
    expect(ofType(fake.events, "error")).toHaveLength(1);
    expect(ofType(fake.events, "turn_end")).toHaveLength(1);
    expect(ofType(fake.events, "tool_result")).toHaveLength(1);
    expect(fake.methods().filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("classifies codex's error codes and HTTP statuses", () => {
    expect(codexNativeError({ message: "slow down", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 429 } } }).kind).toBe("rate_limit");
    expect(codexNativeError({ message: "sign in", codexErrorInfo: "unauthorized" }).kind).toBe("login_needed");
    expect(codexNativeError({ message: "who?", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }).kind).toBe("login_needed");
    expect(codexNativeError({ message: "boom", codexErrorInfo: "internalServerError", additionalDetails: "trace 1" })).toEqual({ kind: "other", message: "boom\ntrace 1" });
  });

  it("treats an error codex will retry as a notice, and the turn goes on", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.note("error", { turnId, error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }, willRetry: true });
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ status: "completed" });
    expect(ofType(fake.events, "retry")).toHaveLength(1);
    expect(ofType(fake.events, "error")).toEqual([]);
  });

  it("reports an unparseable line and carries on; ten in a row lose the connection", async () => {
    const fake = fakeServer();
    const { pending, turnId } = await fake.send();
    fake.stdout.write("not json\n");
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ status: "completed" });
    expect(ofType(fake.events, "error")[0].message).toBe("codex emitted an unparseable line: not json");
    const next = await fake.send("again");
    for (let i = 0; i < MAX_BAD_LINES_IN_A_ROW; i++) fake.stdout.write(`{"bad": ${i}}\n`);
    await expect(next.pending).resolves.toMatchObject({ status: "interrupted", error: { kind: "transport", message: `codex connection lost: ${MAX_BAD_LINES_IN_A_ROW} unparseable lines in a row` } });
  });

  it("ends the turn as interrupted when codex's process ends mid-turn, naming the thread", async () => {
    const fake = fakeServer();
    const { pending } = await fake.send();
    fake.exit(3);
    await expect(pending).resolves.toMatchObject({ status: "interrupted", sessionId: THREAD, error: { kind: "transport" } });
    await until(() => ofType(fake.events, "closed").length === 1);
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ sessionId: THREAD, resumeFailed: false });
  });

  it("answers a request it does not handle with a JSON-RPC error instead of leaving codex waiting", async () => {
    const fake = fakeServer();
    await fake.send();
    fake.emit({ method: "item/tool/call", id: 42, params: { threadId: THREAD, turnId: "turn-1", tool: "x" } });
    await until(() => fake.sent.some((frame) => frame.id === 42));
    expect(fake.sent.find((frame) => frame.id === 42)).toEqual({ id: 42, error: { code: -32601, message: "Shadow Army does not handle item/tool/call" } });
  });

  it("says once per version that codex is newer than its fixtures (CH-8, M2-AC3)", async () => {
    const first = fakeServer({ serverVersion: "0.999.1" });
    await until(() => first.events.some((event) => (event.data as Frame).type === "version_newer"));
    expect(first.events.find((event) => (event.data as Frame).type === "version_newer")!.data).toMatchObject({ message: "codex 0.999.1 is newer than its adapter's fixtures (0.172.0)" });
    await first.channel.close();
    const second = fakeServer({ serverVersion: "0.999.1" });
    await until(() => second.events.some((event) => (event.data as Frame).type === "version"));
    expect(second.events.some((event) => (event.data as Frame).type === "version_newer")).toBe(false);
  });

  it("reports the running codex's version, not the one a resumed thread was saved with (CH-8, M2-AC3)", async () => {
    const fake = fakeServer({ resumeThreadId: THREAD, cliVersion: "0.172.0", serverVersion: "0.173.4" });
    await until(() => ofType(fake.events, "raw").some((data) => data.type === "version_newer"));
    expect(ofType(fake.events, "raw").filter((data) => data.type === "version").map((data) => data.version)).toEqual(["0.173.4"]);
  });
});

describe("codex stopped-turn usage (live finding, codex 0.172.0)", () => {
  it("reports no figures for a stopped turn whose update only repeats the thread's total", async () => {
    const fake = fakeServer();
    const first = await fake.send("one");
    fake.usage(first.turnId, breakdown(26681, 15488, 6));
    fake.completed(first.turnId, "completed");
    await first.pending;
    const second = await fake.send("long story");
    await fake.channel.interrupt();
    fake.usage(second.turnId, breakdown(26681, 15488, 6));
    fake.completed(second.turnId, "interrupted");
    const stopped = await second.pending;
    expect(stopped.status).toBe("interrupted");
    expect(stopped.usage).toBeUndefined();
  });
});

describe("codex resume and the final answer (CH-9, CH-3)", () => {
  it("counts a resumed thread's first turn from its own `last` figures, and its reply from the final answer", async () => {
    const fake = fakeServer({ resumeThreadId: THREAD });
    const { pending, turnId } = await fake.send();
    expect(fake.events.some((event) => (event.data as Frame).type === "resumed")).toBe(true);
    fake.note("item/completed", { turnId, item: { type: "agentMessage", id: "c", text: "Let me look.", phase: "commentary" } });
    fake.note("item/completed", { turnId, item: { type: "agentMessage", id: "f", text: "It is a CLI.", phase: "final_answer" } });
    fake.usage(turnId, breakdown(90000, 0, 900), breakdown(400, 100, 9));
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ text: "It is a CLI.", usage: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 9, raw: { source: "sum_of_last" } } });
  });

  it("keeps a resumed thread's replayed usage out of the next turn's tokens (section 5.1)", async () => {
    const replay = { method: "thread/tokenUsage/updated", params: { threadId: THREAD, turnId: "saved-turn", tokenUsage: { total: breakdown(90000, 0, 90), last: breakdown(190, 0, 10) } } };
    const fake = fakeServer({ resumeThreadId: THREAD, beforeTurn: replay });
    const { pending, turnId } = await fake.send("follow-up");
    fake.usage(turnId, breakdown(90100, 0, 100), breakdown(100, 0, 10));
    fake.completed(turnId, "completed");
    await expect(pending).resolves.toMatchObject({ usage: { inputTokens: 100, outputTokens: 10, raw: { source: "total_less_baseline" } } });
  });

  it("says the resume failed when codex refuses thread/resume", async () => {
    const fake = fakeServer({ resumeThreadId: "gone", refuseResume: true });
    await until(() => ofType(fake.events, "closed").length === 1);
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ resumeFailed: true, reason: { kind: "transport", message: "no rollout found for thread id gone" } });
  });

  it("counts a codex that dies before answering thread/resume as a crash, not a refused resume (review 321 C1)", async () => {
    const fake = fakeServer({ resumeThreadId: THREAD, silentResume: true });
    await until(() => fake.sent.some((frame) => frame.method === "thread/resume"));
    fake.exit(1);
    await until(() => ofType(fake.events, "closed").length === 1);
    expect(ofType(fake.events, "closed")[0]).toMatchObject({ resumeFailed: false, reason: { kind: "transport", message: expect.stringContaining("codex") } });
  });
});
