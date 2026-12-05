import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import type { ChannelEvent } from "./channel.js";
import { ClaudeChannel } from "./claude.js";

// PO-8, MSG-9: the owner's stop ends claude's open background tasks with claude's own `stop_task` control request.
// Hand-written native-shaped frames (the request shape is the installed CLI's `{subtype:"stop_task",task_id}`); no provider calls.
const channels: ClaudeChannel[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(channels.splice(0).map((channel) => channel.close()));
});
const realTimeout = setTimeout;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
async function until(check: () => boolean): Promise<void> {
  // Real timers, kept from before any test fakes them.
  for (let tries = 0; tries < 600; tries++) { if (check()) return; await new Promise((resolve) => realTimeout(resolve, 10)); }
  throw new Error("fake Claude did not reach expected state");
}

async function protocol(options: { badLineQuietMs?: number } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const sent: Record<string, any>[] = [];
  let buffer = "";
  const emit = (frame: Record<string, unknown>) => stdout.write(`${JSON.stringify({ session_id: "stop-task", ...frame })}\n`);
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const frame = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      sent.push(frame);
      if (frame.request?.subtype === "initialize") emit({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } });
    }
  });
  const version = new PassThrough();
  version.end("2.1.295 (Claude Code)\n");
  vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
    pid: 2, stdin: new PassThrough(), stdout: version, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [],
  }).mockResolvedValueOnce({
    pid: 1, stdin, stdout, stderr: new PassThrough(), exited: new Promise(() => {}), close: async () => {}, droppedPath: [],
  });
  const events: ChannelEvent[] = [];
  const channel = new ClaudeChannel({ cwd: tmpdir(), model: "synthetic", instructions: "stop_task", onEvent: (event) => events.push(event), command: { file: process.execPath }, ...options });
  channels.push(channel);
  const send = async (text: string) => {
    const pending = channel.send(text);
    await until(() => sent.some((frame) => frame.type === "user" && frame.message.content === text));
    return { pending, id: sent.filter((frame) => frame.type === "user").at(-1)!.uuid };
  };
  const requests = (subtype: string) => sent.filter((frame) => frame.type === "control_request" && frame.request.subtype === subtype);
  const answer = (request: Record<string, any>, error?: string) => emit({ type: "control_response", response: error
    ? { subtype: "error", request_id: request.request_id, error } : { subtype: "success", request_id: request.request_id, response: {} } });
  const started = (id: string) => emit({ type: "system", subtype: "task_started", task_id: id, description: "npm run dev" });
  const ended = (id: string, status = "stopped") => emit({ type: "system", subtype: "task_notification", task_id: id, status });
  const notices = () => events.filter((event) => event.type === "error").map((event) => (event.data as { message: string }).message);
  /** A turn whose result has come while its tasks run on: the post office's held turn (PO-8). */
  const held = async (...tasks: string[]) => {
    const turn = await send(`start ${tasks.join(" ")}`);
    for (const task of tasks) started(task);
    emit({ type: "result", subtype: "success", user_message_uuid: turn.id, result: "started", usage: {}, total_cost_usd: 0 });
    expect((await turn.pending).status).toBe("completed");
  };
  return { channel, emit, send, sent, requests, answer, started, ended, notices, held, stdout, events };
}

describe("PO-8 stop_task on the owner's stop", () => {
  it("sends no stop_task with zero open tasks; the running turn gets only the native interrupt", async () => {
    const { channel, emit, send, requests } = await protocol();
    const { pending, id } = await send("work");
    await channel.interrupt();
    expect(requests("interrupt")).toHaveLength(1);
    expect(requests("stop_task")).toHaveLength(0);
    emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], user_message_uuid: id, usage: {}, total_cost_usd: 0 });
    expect((await pending).status).toBe("interrupted");
  });

  it("stops one open task alongside the running turn's interrupt", async () => {
    const { channel, emit, send, requests, answer, started, ended } = await protocol();
    const { pending, id } = await send("work");
    started("b1111111a");
    await settle();
    const stop = channel.interrupt();
    await until(() => requests("interrupt").length === 1);
    expect(requests("stop_task").map((frame) => frame.request)).toEqual([{ subtype: "stop_task", task_id: "b1111111a" }]);
    answer(requests("stop_task")[0]!); ended("b1111111a");
    await stop;
    emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], user_message_uuid: id, usage: {}, total_cost_usd: 0 });
    expect((await pending).status).toBe("interrupted");
  });

  it("stops each open task of a held turn, keeps the session open, and a second stop asks nothing again", async () => {
    const { channel, send, emit, requests, answer, ended, started, notices, held } = await protocol();
    await held("b2222222a", "b2222222b", "b2222222c");
    ended("b2222222c", "completed");
    await settle();
    const first = channel.interrupt();
    await until(() => requests("stop_task").length === 2);
    expect(requests("stop_task").map((frame) => frame.request.task_id).sort()).toEqual(["b2222222a", "b2222222b"]);
    expect(requests("interrupt")).toHaveLength(0);
    const second = channel.interrupt();
    await settle();
    expect(requests("stop_task")).toHaveLength(2);
    for (const request of requests("stop_task")) { answer(request); ended(request.request.task_id); }
    await Promise.all([first, second]);
    // The next stop finds nothing open, and the session takes the next turn.
    await channel.interrupt();
    expect(requests("stop_task")).toHaveLength(2);
    const next = await send("next");
    emit({ type: "result", subtype: "success", user_message_uuid: next.id, result: "ok", usage: {}, total_cost_usd: 0 });
    expect((await next.pending).status).toBe("completed");
    expect(notices()).toEqual([]);
    started("b2222222a"); // a late start for an ended id opens nothing
    await settle(); await channel.interrupt();
    expect(requests("stop_task")).toHaveLength(2);
  });

  it("says nothing when a task ends on its own before claude answers its stop_task", async () => {
    const { channel, requests, answer, ended, notices, held } = await protocol();
    await held("b3333333a");
    const stop = channel.interrupt();
    await until(() => requests("stop_task").length === 1);
    ended("b3333333a", "completed");
    answer(requests("stop_task")[0]!, "no such task");
    await stop;
    expect(notices()).toEqual([]);
  });

  it("says nothing when claude refuses the stop_task of a task whose own end notification follows", async () => {
    const { channel, requests, answer, ended, notices, held } = await protocol();
    await held("b3333333b");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = channel.interrupt();
    await until(() => requests("stop_task").length === 1);
    answer(requests("stop_task")[0]!, "task is not running");
    await settle();
    ended("b3333333b", "completed");
    await stop;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notices()).toEqual([]);
  });

  it("asks again on the next stop when claude acknowledged a stop_task but never reported the task ended", async () => {
    const { channel, requests, answer, notices, held } = await protocol();
    await held("b3333333c");
    const stop = channel.interrupt();
    await until(() => requests("stop_task").length === 1);
    answer(requests("stop_task")[0]!);
    // The stop waits a moment for the task's end, then returns without a report.
    await stop;
    void channel.interrupt();
    await until(() => requests("stop_task").length === 2);
    expect(notices()).toEqual([]);
  });

  it("names a task whose stop_task claude refuses, and the next stop asks again", async () => {
    const { channel, requests, answer, notices, held, events } = await protocol();
    await held("b4444444a");
    let returned = false;
    const stop = channel.interrupt().then(() => { returned = true; });
    await until(() => requests("stop_task").length === 1);
    await settle();
    expect(returned).toBe(false);
    answer(requests("stop_task")[0]!, "stop_task is not supported in this context");
    await stop;
    // Review 220 C2: the stop returns once the report is out, and the report names its task for the owner's stop line.
    expect(notices()[0]).toMatch(/did not stop background task b4444444a \(stop_task is not supported in this context\); it is still running/);
    expect(events.filter((event) => event.type === "error").map((event) => (event.data as { task?: string }).task)).toEqual(["b4444444a"]);
    void channel.interrupt();
    await until(() => requests("stop_task").length === 2);
  });

  it("names a task whose stop_task goes unanswered once the control request times out", async () => {
    const { channel, requests, notices, held } = await protocol();
    await held("b5555555a");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = channel.interrupt();
    await until(() => requests("stop_task").length === 1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(notices()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => notices().length === 1);
    expect(notices()[0]).toMatch(/background task b5555555a \(Claude stop_task control request timed out\); it is still running/);
    await stop;
  });

  it("says nothing more when the channel closes with a stop_task pending: the process took its tasks along", async () => {
    const { channel, requests, notices, held } = await protocol();
    await held("b6666666a");
    const stop = channel.interrupt();
    await until(() => requests("stop_task").length === 1);
    await channel.close();
    await stop;
    expect(notices().filter((line) => line.includes("background task"))).toEqual([]);
    await channel.interrupt();
    expect(requests("stop_task")).toHaveLength(1);
  });
});

describe("PO-7: a paused channel keeps its bad-line window (review 219 C3)", () => {
  it("re-arms the quiet window while paused, and recovers only once it reads again", async () => {
    const { channel, send, stdout, requests } = await protocol({ badLineQuietMs: 40 });
    await send("work");
    stdout.write("not json\n");
    await settle();
    channel.pause();
    // Several windows pass while the post office holds the output unread: no stop is asked, so none can time out as a crash.
    await new Promise((resolve) => realTimeout(resolve, 200));
    expect(requests("interrupt")).toHaveLength(0);
    channel.resume();
    await until(() => requests("interrupt").length === 1);
  });
});
