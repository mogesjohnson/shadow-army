import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { windowsOnly } from "./windowsOnly.testutil.js";
import * as managedProcesses from "./processTree.js";
import { CANNOT_LIST, type ChannelEvent, type NativeError, type TurnUsage } from "./channel.js";
import { ClaudeChannel, claudeChannelArgs, claudeVersionProblem, OLDEST_CLAUDE, resolveClaudeLaunch, VERSION_TIMEOUT_MS } from "./claude.js";

// A pass-through wrapper, so one test can fail the instruction file's write after its folder was made (#111 C18).
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, writeFile: vi.fn(real.writeFile), readFile: vi.fn(real.readFile) };
});
const channels: ClaudeChannel[] = [];
const folders: string[] = [];
async function setup(extra: { interruptTimeoutMs?: number; versionTimeoutMs?: number; badLineQuietMs?: number; autonomy?: "supervised" | "auto" | "full"; fakeArgs?: string[] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "sa-native-claude-"));
  folders.push(cwd);
  const events: ChannelEvent[] = [];
  const channel = new ClaudeChannel({ cwd, model: "fake-model", instructions: "Standing instructions remain appended.", onEvent: (event) => events.push(event), command: { file: process.execPath, args: [resolve("test/fakes/claude.mjs"), ...(extra.fakeArgs ?? [])] }, interruptTimeoutMs: extra.interruptTimeoutMs, versionTimeoutMs: extra.versionTimeoutMs, badLineQuietMs: extra.badLineQuietMs, autonomy: extra.autonomy });
  channels.push(channel);
  return { cwd, channel, events };
}
async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 600; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("fake Claude did not reach expected event");
}

/** Hand-written native-shaped S6 regression, not a recorded fixture or live provider test.
 * Owner's Claude 2.1.296 probe observed error_during_execution/is_error with zero usage
 * after interrupt. Streaming usage shapes follow the vendor SDK/API documentation.
 */
async function s6Protocol(autonomy?: "supervised" | "auto" | "full") {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  let buffer = "";
  const emit = (frame: Record<string, unknown>) => stdout.write(`${JSON.stringify({ session_id: "s6-session", ...frame })}\n`);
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
  // The channel reads `claude --version` first (CH-2), which spawns once before the session does.
  const versionOutput = new PassThrough();
  versionOutput.end("2.1.295 (Claude Code)\n");
  const closeChild = vi.fn(async (_options?: { grace?: boolean }) => {});
  const injected = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
    pid: 2, stdin: new PassThrough(), stdout: versionOutput, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [],
  }).mockResolvedValueOnce({
    pid: 1, stdin, stdout, stderr, exited: new Promise(() => {}), close: closeChild, droppedPath: [],
  });
  const events: ChannelEvent[] = [];
  const channel = new ClaudeChannel({ cwd: tmpdir(), model: "synthetic-s6", instructions: "S6 regression", autonomy, onEvent: (event) => events.push(event), command: { file: process.execPath } });
  channels.push(channel);
  // Both one-shot values are used by the constructor's version check and session spawn; later spawns are real.
  const send = async (text = "partial native work") => {
    const pending = channel.send(text);
    await until(() => sent.some((frame) => frame.type === "user" && (frame.message as { content: string }).content === text));
    return { pending, id: (sent.filter((frame) => frame.type === "user").at(-1)!).uuid };
  };
  return { channel, events, emit, send, sent, stdout, stderr, closeChild, spawned: () => injected.mock.calls.map(([options]) => options) };
}

const zeroUsage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const interruptedResult = (id: unknown) => ({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], user_message_uuid: id, usage: zeroUsage, total_cost_usd: 0, modelUsage: {} });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(channels.splice(0).map((channel) => channel.close()));
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("native persistent Claude channel (synthetic protocol; no provider calls)", () => {
  it("keeps the other messages' cache-write sum when one message lacks the field (review 305 C2)", async () => {
    const { channel, emit, send } = await s6Protocol();
    const { pending, id } = await send();
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "with-write", usage: { input_tokens: 20, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 1 } } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "no-write", usage: { input_tokens: 30, cache_read_input_tokens: 9, output_tokens: 1 } } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "also-write", usage: { input_tokens: 5, cache_creation_input_tokens: 4, cache_read_input_tokens: 1, output_tokens: 1 } } });
    await channel.interrupt();
    emit(interruptedResult(id));
    const usage = (await pending).usage;
    expect(usage).toMatchObject({ inputTokens: 55, cachedInputTokens: 17, cacheCreationInputTokens: 7, cacheCreationPartial: true });
    const steps = usage?.raw.mainMessages as { messageId: string; assistant?: Record<string, unknown> }[];
    expect(steps.find((step) => step.messageId === "no-write")?.assistant?.cache_creation_input_tokens).toBeUndefined();
  });

  it("recovers only this stopped turn's main provider usage, deduplicates response ids and retains zero terminal evidence", async () => {
    const { channel, events, emit, send } = await s6Protocol();
    const first = await send("earlier completed turn");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "earlier", usage: { input_tokens: 9999, output_tokens: 1 } } });
    emit({ type: "result", subtype: "success", user_message_uuid: first.id, result: "done", usage: { input_tokens: 9999, output_tokens: 12 }, total_cost_usd: 0.03 });
    await first.pending;

    const { pending, id } = await send();
    const stepA = { input_tokens: 20, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 1 };
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "step-a", usage: stepA } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 4 } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 6 } } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "step-a", content: [{ type: "tool_use", id: "edit-a", name: "Edit", input: {} }], usage: stepA } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "step-a", content: [{ type: "tool_use", id: "edit-b", name: "Edit", input: {} }], usage: stepA } });
    const stepB = { input_tokens: 30, cache_creation_input_tokens: 4, cache_read_input_tokens: 9, output_tokens: 1 };
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "step-b", usage: stepB } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 8 } } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "step-b", usage: stepB } });
    emit({ type: "assistant", parent_tool_use_id: "agent-tool", message: { id: "auxiliary", usage: { input_tokens: 9000, output_tokens: 5000 } } });
    emit({ type: "stream_event", parent_tool_use_id: "agent-tool", event: { type: "message_start", message: { id: "auxiliary", usage: { input_tokens: 9000 } } } });
    emit({ type: "stream_event", parent_tool_use_id: "agent-tool", event: { type: "message_delta", usage: { output_tokens: 5000 } } });
    await channel.interrupt();
    emit(interruptedResult(id));
    const result = await pending;
    expect(result.status).toBe("interrupted");
    expect(result.error).toBeUndefined();
    expect(result.contextTokens).toBe(43);
    expect(result.usage).toMatchObject({ inputTokens: 50, cachedInputTokens: 16, outputTokens: undefined, raw: { source: "assistant_and_stream", terminal: { ...zeroUsage, total_cost_usd: 0, modelUsage: {} } } });
    expect(result.usage?.costUsd).toBeUndefined();
    expect(result.usage?.costSource).toBeUndefined();
    expect((result.usage?.raw.mainMessages as unknown[])).toHaveLength(2);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
    expect(events.some((event) => event.type === "usage" && (event.data as { scope: string }).scope === "auxiliary")).toBe(true);
    expect(events.filter((event) => event.type === "error")).toHaveLength(0);

    // The zero interruption total must not reset the previous cumulative baseline. Its
    // missing cost boundary also makes the next turn's delta unknown, not prior+new spend.
    const next = await send("next explicit turn");
    emit({ type: "result", subtype: "success", user_message_uuid: next.id, result: "next", total_cost_usd: 0.1, usage: { input_tokens: 15, output_tokens: 2 } });
    expect((await next.pending).usage?.costUsd).toBeUndefined();
    const later = await send("later explicit turn");
    emit({ type: "result", subtype: "success", user_message_uuid: later.id, result: "later", total_cost_usd: 0.13 });
    expect((await later.pending).usage?.costUsd).toBeCloseTo(0.03);
  });

  it("recovers stream-only input/cache usage but leaves assistant-only output placeholders unknown", async () => {
    const { channel, emit, send } = await s6Protocol();
    const streamed = await send("streamed work");
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "stream-only", usage: { input_tokens: 21, cache_read_input_tokens: 8, cache_creation_input_tokens: 4, output_tokens: 1 } } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 5 } } });
    await channel.interrupt();
    emit(interruptedResult(streamed.id));
    expect((await streamed.pending).usage).toMatchObject({ inputTokens: 21, cachedInputTokens: 8, outputTokens: undefined });
    const assistantOnly = await send("assistant-only work");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "assistant-only", usage: { input_tokens: 11, cache_read_input_tokens: 2, output_tokens: 1 } } });
    await channel.interrupt();
    emit(interruptedResult(assistantOnly.id));
    const usage = (await assistantOnly.pending).usage;
    expect(usage?.inputTokens).toBe(11);
    expect(usage?.outputTokens).toBeUndefined();
  });

  it("keeps execution errors failed when no stop was requested", async () => {
    const { emit, send } = await s6Protocol();
    const { pending, id } = await send();
    emit({ ...interruptedResult(id), errors: ["Native execution failed"] });
    expect(await pending).toMatchObject({ status: "failed", error: { kind: "other", message: "Native execution failed" } });
  });

  it("leaves usage and the next cost delta unknown when a stopped turn supplies no provider evidence", async () => {
    const { channel, emit, send } = await s6Protocol();
    const stopped = await send("stop without usage");
    await channel.interrupt();
    emit({ ...interruptedResult(stopped.id), usage: undefined, total_cost_usd: undefined });
    const result = await stopped.pending;
    expect(result.status).toBe("interrupted");
    expect(result.usage).toBeUndefined();
    const next = await send("first cumulative cost after stop");
    emit({ type: "result", subtype: "success", user_message_uuid: next.id, result: "done", usage: { input_tokens: 12, output_tokens: 3 }, total_cost_usd: 0.08 });
    expect((await next.pending).usage?.costUsd).toBeUndefined();
  });

  it("reports no cost for a stopped turn but keeps its totals as the next baseline (CH-2)", async () => {
    const { channel, emit, send } = await s6Protocol();
    const first = await send("known previous cost");
    emit({ type: "result", subtype: "success", user_message_uuid: first.id, result: "done", total_cost_usd: 0.03 });
    await first.pending;
    const stopped = await send("stopped work with reported cost");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "reported-input", usage: { input_tokens: 20, output_tokens: 1 } } });
    await channel.interrupt();
    emit({ ...interruptedResult(stopped.id), total_cost_usd: 0.05 });
    const result = await stopped.pending;
    expect(result.status).toBe("interrupted");
    expect(result.usage?.inputTokens).toBe(20);
    expect(result.usage?.outputTokens).toBeUndefined();
    // CH-2: a stopped turn's cost reads "not reported" even where its totals grew; the totals are the next baseline.
    expect(result.usage?.costUsd).toBeUndefined();
    const next = await send("after the stop");
    emit({ type: "result", subtype: "success", user_message_uuid: next.id, result: "done", usage: { input_tokens: 4, output_tokens: 2 }, total_cost_usd: 0.06 });
    expect((await next.pending).usage?.costUsd).toBeCloseTo(0.01);
  });

  // CH-2: usage figures per turn, from the result's running totals.
  it("takes a turn's cost from its totals less the result before it; /clear and a total below the baseline start over", async () => {
    const { emit, send } = await s6Protocol();
    const turn = async (text: string, total: number | undefined) => {
      const sent = await send(text);
      emit({ type: "result", subtype: "success", user_message_uuid: sent.id, result: "ok", usage: { input_tokens: 3, output_tokens: 1 }, total_cost_usd: total });
      return (await sent.pending).usage?.costUsd;
    };
    expect(await turn("first", 0.1)).toBeCloseTo(0.1);
    expect(await turn("second", 0.25)).toBeCloseTo(0.15);
    // /clear (also /reset and /new): claude's totals start over, so the result's own totals are the turn's figures.
    expect(await turn("/clear", 0.02)).toBeCloseTo(0.02);
    expect(await turn("after the clear", 0.05)).toBeCloseTo(0.03);
    expect(await turn("/new", 0.01)).toBeCloseTo(0.01);
    // A total above zero but below the baseline has started over without a command.
    expect(await turn("quiet restart", 0.002)).toBeCloseTo(0.002);
    expect(await turn("then", 0.012)).toBeCloseTo(0.01);
  });

  it("flags a known-subtotal cache write after a zero total (review 306 C2)", async () => {
    const { emit, send } = await s6Protocol();
    const free = await send("zero cost");
    emit({ type: "result", subtype: "success", user_message_uuid: free.id, result: "ok", usage: { input_tokens: 5, output_tokens: 2 }, total_cost_usd: 0 });
    await free.pending;
    const after = await send("after zero");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "after-a", usage: { input_tokens: 4, cache_creation_input_tokens: 20, output_tokens: 1 } } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "after-b", usage: { input_tokens: 3, output_tokens: 1 } } });
    emit({ type: "result", subtype: "success", user_message_uuid: after.id, result: "ok", usage: { input_tokens: 6, output_tokens: 2 }, total_cost_usd: 0.4 });
    expect((await after.pending).usage).toMatchObject({ inputTokens: 7, cacheCreationInputTokens: 20, cacheCreationPartial: true, outputTokens: 2 });
  });

  it("never takes a zero total as a baseline: the next result reports no cost and becomes the baseline", async () => {
    const { emit, send } = await s6Protocol();
    const first = await send("first");
    emit({ type: "result", subtype: "success", user_message_uuid: first.id, result: "ok", usage: { input_tokens: 3, output_tokens: 1 }, total_cost_usd: 0.1 });
    await first.pending;
    const free = await send("zero cost");
    emit({ type: "result", subtype: "success", user_message_uuid: free.id, result: "ok", usage: { input_tokens: 5, cache_creation_input_tokens: 21844, output_tokens: 2 }, total_cost_usd: 0 });
    const zero = (await free.pending).usage;
    expect(zero?.costUsd).toBeUndefined();
    expect(zero).toMatchObject({ inputTokens: 5, cacheCreationInputTokens: 21844 });
    const after = await send("after zero");
    // CH-2: with no result before it, input and cache are the main-loop messages' sums and output is the result's.
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "after-a", usage: { input_tokens: 4, cache_read_input_tokens: 2, cache_creation_input_tokens: 20, output_tokens: 1 } } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "after-b", usage: { input_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 5, output_tokens: 1 } } });
    emit({ type: "result", subtype: "success", user_message_uuid: after.id, result: "ok", usage: { input_tokens: 6, output_tokens: 2 }, total_cost_usd: 0.4 });
    const next = (await after.pending).usage;
    expect(next?.costUsd).toBeUndefined();
    expect(next).toMatchObject({ inputTokens: 7, cachedInputTokens: 3, cacheCreationInputTokens: 25, outputTokens: 2 });
    expect(next?.cacheCreationPartial).toBeUndefined();
    expect(next?.raw.models).toBeUndefined();
    const later = await send("later");
    emit({ type: "result", subtype: "success", user_message_uuid: later.id, result: "ok", usage: { input_tokens: 6, output_tokens: 2 }, total_cost_usd: 0.45 });
    expect((await later.pending).usage?.costUsd).toBeCloseTo(0.05);
  });

  it("reads input, cache and cost, and no output, for an all-zero result that is not a stop", async () => {
    const { emit, send } = await s6Protocol();
    const crashed = await send("crashed");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", usage: { input_tokens: 30, cache_read_input_tokens: 10, output_tokens: 1 } } });
    emit({ type: "result", subtype: "success", user_message_uuid: crashed.id, result: "", usage: zeroUsage, total_cost_usd: 0, modelUsage: {} });
    const usage = (await crashed.pending).usage;
    expect(usage).toMatchObject({ inputTokens: 30, cachedInputTokens: 10, outputTokens: undefined });
    expect(usage?.costUsd).toBeUndefined();
  });

  it("treats a result whose modelUsage counters are all zero as a zero result (CH-2)", async () => {
    const { emit, send } = await s6Protocol();
    const crashed = await send("zero counters");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "z1", usage: { input_tokens: 12, cache_read_input_tokens: 4, output_tokens: 1 } } });
    emit({ type: "result", subtype: "success", user_message_uuid: crashed.id, result: "", usage: zeroUsage, total_cost_usd: 0, modelUsage: { "fake-claude": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, costUSD: 0, contextWindow: 200000 } } });
    const usage = (await crashed.pending).usage;
    expect(usage).toMatchObject({ inputTokens: 12, cachedInputTokens: 4, outputTokens: undefined });
    expect(usage?.costUsd).toBeUndefined();
  });

  it("passes the vendor's contextWindow from modelUsage on the turn usage event (review 203 C1)", async () => {
    const { channel, events, emit, send } = await s6Protocol();
    const sent = await send("window");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "w1", model: "synthetic-s6", usage: { input_tokens: 700000, output_tokens: 5 } } });
    emit({ type: "result", subtype: "success", user_message_uuid: sent.id, result: "ok", usage: { input_tokens: 700000, output_tokens: 5 }, total_cost_usd: 0.4, modelUsage: { "haiku-sub": { inputTokens: 10, outputTokens: 1, costUSD: 0, contextWindow: 200000 }, "synthetic-s6[1m]": { inputTokens: 700000, outputTokens: 5, costUSD: 0.4, contextWindow: 1000000 } } });
    await sent.pending;
    const turn = events.filter((event) => event.type === "usage").map((event) => event.data as { scope: string; contextWindow?: number }).find((data) => data.scope === "turn");
    expect(turn?.contextWindow).toBe(1000000);
    await channel.close();
  });

  it("reports no output for a stopped turn whose stream closes before its result (CH-2)", async () => {
    const { channel, emit, send } = await s6Protocol();
    const stopped = await send("stopped");
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: "s1", usage: { input_tokens: 9, cache_read_input_tokens: 3, output_tokens: 1 } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "s1", usage: { input_tokens: 9 } } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 7 } } });
    await channel.interrupt();
    await channel.close();
    const usage = (await stopped.pending).usage;
    expect(usage).toMatchObject({ inputTokens: 9, cachedInputTokens: 3 });
    expect(usage?.outputTokens).toBeUndefined();
  });

  it("does not take a lower total after a gap for a new session; only /clear starts over then (CH-2)", async () => {
    const { emit, send } = await s6Protocol();
    const first = await send("first");
    emit({ type: "result", subtype: "success", user_message_uuid: first.id, result: "ok", usage: { input_tokens: 3, output_tokens: 1 }, total_cost_usd: 0.5 });
    await first.pending;
    const gap = await send("gap");
    emit({ type: "result", subtype: "success", user_message_uuid: gap.id, result: "ok", usage: { input_tokens: 3, output_tokens: 1 } });
    await gap.pending;
    const lower = await send("lower");
    emit({ type: "result", subtype: "success", user_message_uuid: lower.id, result: "ok", usage: { input_tokens: 3, output_tokens: 1 }, total_cost_usd: 0.2 });
    expect((await lower.pending).usage?.costUsd).toBeUndefined();
    const gap2 = await send("gap again");
    emit({ type: "result", subtype: "success", user_message_uuid: gap2.id, result: "ok", usage: { input_tokens: 3, output_tokens: 1 }, total_cost_usd: 0 });
    await gap2.pending;
    const cleared = await send("/clear");
    emit({ type: "result", subtype: "success", user_message_uuid: cleared.id, result: "", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01 });
    expect((await cleared.pending).usage?.costUsd).toBeCloseTo(0.01);
  });

  it("gives each turn its own per-model figures, subagent models included, which add up to the last result (CH-2, M1-AC3)", async () => {
    const { emit, send } = await s6Protocol();
    const totals = [
      { main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 50, costUSD: 0.1, contextWindow: 200000 } },
      { main: { inputTokens: 250, outputTokens: 30, cacheReadInputTokens: 120, costUSD: 0.25, contextWindow: 200000 }, sub: { inputTokens: 400, outputTokens: 40, costUSD: 0.05 } },
      { main: { inputTokens: 300, outputTokens: 35, cacheReadInputTokens: 200, costUSD: 0.3, contextWindow: 200000 }, sub: { inputTokens: 900, outputTokens: 90, costUSD: 0.1 } },
    ];
    const turns: Record<string, Record<string, number>>[] = [];
    const costs: number[] = [];
    const firstClass: TurnUsage["models"][] = [];
    for (const [index, modelUsage] of totals.entries()) {
      const turn = await send(`turn ${index}`);
      const total = Object.values(modelUsage).reduce((sum, entry) => sum + entry.costUSD, 0);
      emit({ type: "result", subtype: "success", user_message_uuid: turn.id, result: "ok", usage: { input_tokens: 5, output_tokens: 1 }, total_cost_usd: total, modelUsage });
      const usage = (await turn.pending).usage!;
      turns.push(usage.raw.models as Record<string, Record<string, number>>);
      firstClass.push(usage.models);
      costs.push(usage.costUsd!);
    }
    expect(turns[1]).toEqual({ main: { inputTokens: 150, outputTokens: 20, cacheReadInputTokens: 70, costUSD: expect.closeTo(0.15) }, sub: { inputTokens: 400, outputTokens: 40, costUSD: 0.05 } });
    // #124 C1: the same figures as TurnUsage's own per-model field, in its names.
    expect(firstClass[1]).toEqual({ main: { inputTokens: 150, outputTokens: 20, cachedInputTokens: 70, costUsd: expect.closeTo(0.15) }, sub: { inputTokens: 400, outputTokens: 40, costUsd: 0.05 } });
    for (const model of ["main", "sub"]) expect(firstClass.reduce((sum, models) => sum + (models?.[model]?.inputTokens ?? 0), 0)).toBe((totals[2] as Record<string, Record<string, number>>)[model].inputTokens);
    for (const model of ["main", "sub"]) for (const key of ["inputTokens", "outputTokens", "costUSD"]) {
      const sum = turns.reduce((total, models) => total + (models[model]?.[key] ?? 0), 0);
      expect(sum).toBeCloseTo((totals[2] as Record<string, Record<string, number>>)[model][key]);
    }
    expect(costs.reduce((sum, cost) => sum + cost, 0)).toBeCloseTo(0.4);
    // A stopped turn reports no per-model figures, and its totals are the next baseline.
    const stopped = await send("stopped");
    emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], user_message_uuid: stopped.id, terminal_reason: "aborted_tools", usage: zeroUsage, total_cost_usd: 0.5, modelUsage: { main: { inputTokens: 350, outputTokens: 40, costUSD: 0.4 }, sub: { inputTokens: 900, outputTokens: 90, costUSD: 0.1 } } });
    const stoppedUsage = (await stopped.pending).usage;
    expect(stoppedUsage?.raw.models).toBeUndefined();
    expect(stoppedUsage?.models).toBeUndefined();
    const after = await send("after stop");
    emit({ type: "result", subtype: "success", user_message_uuid: after.id, result: "ok", usage: { input_tokens: 5, output_tokens: 1 }, total_cost_usd: 0.6, modelUsage: { main: { inputTokens: 360, outputTokens: 41, costUSD: 0.5 }, sub: { inputTokens: 900, outputTokens: 90, costUSD: 0.1 } } });
    expect((await after.pending).usage?.raw.models).toEqual({ main: { inputTokens: 10, outputTokens: 1, costUSD: expect.closeTo(0.1) }, sub: { inputTokens: 0, outputTokens: 0, costUSD: 0 } });
    // /clear starts the totals over: that turn's own totals are its figures.
    const cleared = await send("/clear");
    emit({ type: "result", subtype: "success", user_message_uuid: cleared.id, result: "", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01, modelUsage: { main: { inputTokens: 1, outputTokens: 1, costUSD: 0.01 } } });
    const clearedUsage = (await cleared.pending).usage;
    expect(clearedUsage?.raw.models).toEqual({ main: { inputTokens: 1, outputTokens: 1, costUSD: 0.01 } });
    expect(clearedUsage?.models).toEqual({ main: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } });
  });

  it.each([
    ["no map", undefined],
    ["an empty map", {}],
    ["an entry with no counters", { main: { contextWindow: 200000 } }],
    ["a malformed entry beside a good one", { main: { inputTokens: 200, costUSD: 0.2 }, sub: null }],
  ])("gives no per-model figures across a result with a cost and %s, then resumes (#111 C6)", async (_name, gap) => {
    const { emit, send } = await s6Protocol();
    let turns = 0;
    const turnUsage = async (total: number, modelUsage: unknown, text = `turn ${turns++}`) => {
      const sent = await send(text);
      emit({ type: "result", subtype: "success", user_message_uuid: sent.id, result: "ok", usage: { input_tokens: 5, output_tokens: 1 }, total_cost_usd: total, modelUsage });
      return (await sent.pending).usage!;
    };
    await turnUsage(0.1, { main: { inputTokens: 100, costUSD: 0.1 }, sub: { inputTokens: 40, costUSD: 0 } });
    await turnUsage(0.2, gap);
    const across = await turnUsage(0.3, { main: { inputTokens: 300, costUSD: 0.25 }, sub: { inputTokens: 90, costUSD: 0.05 } });
    expect(across.costUsd).toBeCloseTo(0.1);
    expect(across.models).toBeUndefined();
    expect(across.raw.models).toBeUndefined();
    const next = await turnUsage(0.35, { main: { inputTokens: 330, costUSD: 0.3 }, sub: { inputTokens: 90, costUSD: 0.05 } });
    expect(next.models).toEqual({ main: { inputTokens: 30, costUsd: expect.closeTo(0.05) }, sub: { inputTokens: 0, costUsd: 0 } });
    // A known reset makes the totals local, so they need no boundary.
    await turnUsage(0.4, gap);
    const cleared = await turnUsage(0.01, { main: { inputTokens: 7, costUSD: 0.01 } }, "/clear");
    expect(cleared.models).toEqual({ main: { inputTokens: 7, costUsd: 0.01 } });
    await turnUsage(0.2, gap);
    const lower = await turnUsage(0.05, { main: { inputTokens: 9, costUSD: 0.05 } });
    expect(lower.models).toEqual({ main: { inputTokens: 9, costUsd: 0.05 } });
  });

  it("leaves out a counter the previous result's model entry did not carry (#111 C6)", async () => {
    const { emit, send } = await s6Protocol();
    const first = await send("first");
    emit({ type: "result", subtype: "success", user_message_uuid: first.id, result: "ok", total_cost_usd: 0.1, modelUsage: { main: { costUSD: 0.1 } } });
    await first.pending;
    const second = await send("second");
    emit({ type: "result", subtype: "success", user_message_uuid: second.id, result: "ok", total_cost_usd: 0.15, modelUsage: { main: { inputTokens: 500, costUSD: 0.15 } } });
    expect((await second.pending).usage?.models).toEqual({ main: { costUsd: expect.closeTo(0.05) } });
  });

  // M1-AC14 (unit part): the live run is the owner's.
  it("starts every claude process with auto memory off, in its environment and in --settings, over an inherited 0", async () => {
    const before = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0";
    try {
      // Each mode starts twice: a post-office restart builds a new channel through the same launches.
      let spawned: () => managedProcesses.ManagedProcessOptions[] = () => [];
      for (const autonomy of ["supervised", "auto", "full", "full"] as const) {
        const before = spawned().length;
        ({ spawned } = await s6Protocol(autonomy));
        await until(() => spawned().length >= before + 2);
      }
      // The version probe and the session, for every start: both settings values on each.
      expect(spawned()).toHaveLength(8);
      for (const call of spawned()) {
        expect(call.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
        expect(JSON.parse(call.args![call.args!.indexOf("--settings") + 1])).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
      }
      expect(spawned().filter((call) => call.args?.includes("--version"))).toHaveLength(4);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY; else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = before;
    }
    for (const autonomy of ["supervised", "auto", "full"] as const) expect(claudeChannelArgs({ cwd: ".", model: "fake", instructions: "", autonomy, onEvent: () => {} })).toContain("--settings");
  });

  it.each([["rate_limit", "rate_limit", "API Error: rate limit"], ["invalid_request", "context_overflow", "API Error: prompt is too long"]])("does not let stop hide an earlier %s failure", async (code, kind, text) => {
    const { channel, emit, send } = await s6Protocol();
    const { pending, id } = await send();
    emit({ type: "assistant", parent_tool_use_id: null, error: code, message: { id: "error-response", content: [{ type: "text", text }] } });
    await channel.interrupt();
    emit({ ...interruptedResult(id), errors: ["Native turn stopped"] });
    expect(await pending).toMatchObject({ status: "failed", error: { kind, message: text } });
  });

  it("keeps an earlier typed failure when an aborted terminal does not set is_error", async () => {
    const { channel, emit, send } = await s6Protocol();
    const { pending, id } = await send();
    emit({ type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { id: "rate-response", content: [{ type: "text", text: "API Error: rate limit" }] } });
    await channel.interrupt();
    emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: id, terminal_reason: "aborted_tools", result: "Native turn stopped" });
    expect(await pending).toMatchObject({ status: "failed", error: { kind: "rate_limit", message: "API Error: rate limit" } });
  });

  it.each([["rate_limit", "rate_limit", "Rate limit from terminal"], ["context_overflow", "context_overflow", "Context overflow from terminal"]])("keeps a terminal-only %s distinct when it races stop", async (code, kind, message) => {
    const { channel, emit, send } = await s6Protocol();
    const { pending, id } = await send();
    await channel.interrupt();
    emit({ ...interruptedResult(id), error: code, errors: [message] });
    expect(await pending).toMatchObject({ status: "failed", error: { kind, message } });
  });

  it("honors native completion racing a requested stop and ignores foreign/background results", async () => {
    const { channel, events, emit, send } = await s6Protocol();
    const { pending, id } = await send();
    emit({ ...interruptedResult("another-turn"), total_cost_usd: 500 });
    emit({ ...interruptedResult(id), origin: { kind: "task-notification" }, total_cost_usd: 600 });
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(0);
    await channel.interrupt();
    emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: id, result: "Already completed", usage: { input_tokens: 10, output_tokens: 2 }, total_cost_usd: 0.03 });
    expect(await pending).toMatchObject({ status: "completed", text: "Already completed", usage: { costUsd: 0.03 } });
  });

  it("ends a turn only on a result whose uuid list names its message (CH-2, C2)", async () => {
    const { emit, send } = await s6Protocol();
    const first = await send("earlier");
    emit({ type: "result", subtype: "success", user_message_uuids: [first.id], result: "first reply", total_cost_usd: 0.03 });
    expect(await first.pending).toMatchObject({ status: "completed", text: "first reply" });
    const second = await send("later");
    emit({ type: "result", subtype: "success", user_message_uuids: [first.id], result: "stale earlier reply", total_cost_usd: 0.05 });
    emit({ type: "result", subtype: "success", user_message_uuids: ["unrelated", second.id], result: "true reply", total_cost_usd: 0.1 });
    const result = await second.pending;
    expect(result).toMatchObject({ status: "completed", text: "true reply" });
    // The stale result moved no usage baseline: the delta runs from the first turn's total.
    expect(result.usage?.costUsd).toBeCloseTo(0.07);
  });

  it("redacts the whole malformed line before logging it, then excerpts the redacted text (CH-1, C12)", async () => {
    const { events, stdout, send } = await s6Protocol();
    await send("bad line");
    // The secret straddles the 200-character excerpt boundary; the diagnostic sits past it.
    const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz";
    stdout.write(`{broken ${"x".repeat(180)} ${secret} diagnostic-tail\n`);
    await until(() => events.some((event) => event.type === "error"));
    const raw = events.find((event) => event.type === "raw" && (event.data as { type?: string }).type === "unparseable_line")!.data as { text: string };
    const error = events.find((event) => event.type === "error")!.data as NativeError;
    expect(raw.text).toContain("diagnostic-tail");
    for (const text of [raw.text, error.message]) expect(text).not.toMatch(/sk-ant-a/);
    expect(error.message.length).toBeLessThan(400);
  });

  it("leaves a result naming no message as a log-only frame (CH-2, C10)", async () => {
    const { emit, send } = await s6Protocol();
    const first = await send("earlier");
    emit({ type: "result", subtype: "success", user_message_uuid: first.id, result: "first reply", total_cost_usd: 0.03 });
    await first.pending;
    const second = await send("later");
    let settled = false;
    void second.pending.then(() => { settled = true; });
    emit({ type: "result", subtype: "success", result: "unbound", total_cost_usd: 0.05 });
    emit({ type: "result", subtype: "success", user_message_uuid: "", user_message_uuids: [], result: "empty", total_cost_usd: 0.06 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    emit({ type: "result", subtype: "success", user_message_uuid: second.id, result: "true reply", total_cost_usd: 0.1 });
    const result = await second.pending;
    expect(result).toMatchObject({ status: "completed", text: "true reply" });
    // Neither unbound result moved the usage baseline.
    expect(result.usage?.costUsd).toBeCloseTo(0.07);
  });

  it("marks a completed result without a cost total as a gap, not part of the next turn's estimate (C5)", async () => {
    const { emit, send } = await s6Protocol();
    const costs: (number | undefined)[] = [];
    for (const total of [0.03, undefined, 0.1, 0.12]) {
      const { pending, id } = await send(`turn ${costs.length}`);
      emit({ type: "result", subtype: "success", user_message_uuid: id, result: "done", usage: { input_tokens: 1, output_tokens: 1 }, ...(total === undefined ? {} : { total_cost_usd: total }) });
      costs.push((await pending).usage?.costUsd);
    }
    expect(costs[0]).toBeCloseTo(0.03);
    expect(costs.slice(1, 3)).toEqual([undefined, undefined]);
    expect(costs[3]).toBeCloseTo(0.02);
  });

  it.runIf(process.platform === "win32")("preserves multiline standing text through a real Windows batch shim and removes its append file", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sa-native-claude-batch-"));
    // The shim sits outside the soldier's folder: an executable inside it is refused (C11).
    const bin = await mkdtemp(join(tmpdir(), "sa-native-claude-bin-"));
    folders.push(cwd, bin);
    const batch = join(bin, "fake-claude.cmd");
    await writeFile(batch, `@echo off\r\n"${process.execPath}" "${resolve("test/fakes/claude.mjs")}" %*\r\n`);
    const instructions = "First line 🌙\r\nSecond line with \"quotes\" & literal %values%.\nThird line.";
    const channel = new ClaudeChannel({ cwd, model: "fake-model", instructions, onEvent: () => {}, command: { file: batch } });
    channels.push(channel);
    const inspection = JSON.parse((await channel.send("inspect")).text);
    expect(inspection.appendText).toBe(instructions);
    expect(inspection.args).not.toContain("--system-prompt-file");
    expect(inspection.args).not.toContain(instructions);
    // The settings JSON survives both cmd.exe passes intact (CH-2, C3).
    expect(JSON.parse(inspection.args[inspection.args.indexOf("--settings") + 1])).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
    const instructionPath = inspection.args[inspection.args.indexOf("--append-system-prompt-file") + 1];
    await channel.close();
    await expect(readFile(instructionPath)).rejects.toThrow();
  }, 45_000);

  windowsOnly("settles pending work once and reports uncertain containment without rejecting an event-triggered close", async () => {
    const original = managedProcesses.spawnManagedProcess;
    const injected = vi.spyOn(managedProcesses, "spawnManagedProcess").mockImplementationOnce(original).mockImplementationOnce(async (options) => {
      const child = await original(options);
      return { ...child, close: async () => { await child.close(); throw new Error("injected containment uncertainty"); } };
    });
    try {
      const { channel, events } = await setup();
      const result = await channel.send("die");
      expect(result.status).toBe("interrupted");
      expect(result.error?.message).toContain("containment failed");
      await expect(channel.close()).resolves.toBeUndefined();
      expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
      expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ containmentStopped: false });
    } finally { injected.mockRestore(); }
  }, 15_000);

  windowsOnly("keeps one process, session and history across two turns with appended instructions", async () => {
    const { channel } = await setup();
    const first = await channel.send("inspect");
    const second = await channel.send("inspect");
    const a = JSON.parse(first.text), b = JSON.parse(second.text);
    expect(a.pid).toBe(b.pid);
    expect(first.sessionId).toBe(second.sessionId);
    expect(b.history).toEqual(["inspect", "inspect"]);
    expect(a.args).toContain("--append-system-prompt");
    expect(a.args).toContain("Standing instructions remain appended.");
    expect(a.args).not.toContain("--system-prompt");
    expect(a.args).not.toContain("--no-session-persistence");
    expect(a.args).not.toContain("--bare");
    expect(second.usage?.costUsd).toBeCloseTo(0.03);
    expect(second.usage?.costSource).toBe("native_cli_estimate");
    expect(second.usage?.raw.total_cost_usd).toBe(0.06);
  }, 15_000);

  windowsOnly("turns auto memory off in the environment and in --settings over an inherited 0 (CH-2, C3)", async () => {
    const previous = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0";
    try {
      const { channel } = await setup();
      const inspection = JSON.parse((await channel.send("inspect")).text);
      expect(inspection.autoMemoryOff).toBe("1");
      expect(JSON.parse(inspection.args[inspection.args.indexOf("--settings") + 1])).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY; else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = previous;
    }
  }, 15_000);

  it("uses each native autonomy mode without disabling native tools", () => {
    const opts = { cwd: ".", model: "fake", instructions: "", onEvent: () => {} };
    expect(claudeChannelArgs(opts)).toContain("plan");
    expect(claudeChannelArgs({ ...opts, autonomy: "auto" })).toContain("auto");
    expect(claudeChannelArgs({ ...opts, autonomy: "full" })).toContain("bypassPermissions");
    expect(claudeChannelArgs(opts)).not.toContain("--tools");
  });

  it("resumes with Claude Code's own --resume, and reports a resume it refuses so the post office starts fresh (CH-9, review 318 C1)", async () => {
    const opts = { cwd: ".", model: "fake", instructions: "", onEvent: () => {} };
    expect(claudeChannelArgs({ ...opts, resumeSessionId: "sess-1" }).slice(-2)).toEqual(["--resume", "sess-1"]);
    expect(claudeChannelArgs(opts)).not.toContain("--resume");
    const cwd = await mkdtemp(join(tmpdir(), "sa-native-claude-")); folders.push(cwd);
    // claude's own refusal, as `claude -p --input-format stream-json --resume <unknown id>` printed it on 2026-12-18 (no input read).
    const refusing = join(cwd, "refusing.mjs");
    await writeFile(refusing, `const at = process.argv.indexOf("--resume");
if (at < 0) await import(${JSON.stringify(new URL(`file:///${resolve("test/fakes/claude.mjs").replace(/\\/g, "/").replace(/^\//, "")}`).href)});
else { const id = process.argv[at + 1]; process.stderr.write("No conversation found with session ID: " + id + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: id, errors: ["No conversation found with session ID: " + id], startup_failure_reason: "resume_target_not_found" }) + "\\n");
  process.exit(1); }
`);
    const events: ChannelEvent[] = [];
    channels.push(new ClaudeChannel({ cwd, model: "fake-model", instructions: "x", onEvent: (event) => events.push(event), command: { file: process.execPath, args: [refusing] }, resumeSessionId: "3f2c1a7e-0000-4000-8000-000000000002" }));
    await until(() => events.some((event) => event.type === "closed"));
    expect(events.find((event) => event.type === "closed")!.data).toMatchObject({ resumeFailed: true, refusedStart: false });
  }, 15_000);

  windowsOnly("decodes JSON lines and UTF-8 characters split across chunks", async () => {
    const { channel, events } = await setup();
    expect((await channel.send("split")).text).toBe("split 🌙");
    expect(events.filter((event) => event.type === "text").map((event) => event.data)).toEqual(["split 🌙"]);
  }, 15_000);

  windowsOnly("shows one unparseable line as a redacted error of kind other and carries on (W11-2, CH-1)", async () => {
    const { channel, events } = await setup();
    const result = await channel.send("malformed-once");
    expect(result.status).toBe("completed");
    expect(result.text).toBe("after bad line");
    const errors = events.filter((event) => event.type === "error").map((event) => event.data as NativeError);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe("other");
    expect(errors[0].message).toContain("broken JSON");
    expect(errors[0].message).not.toContain("sk-ant-abcdefghijklmnop");
    expect(events.some((event) => event.type === "raw" && (event.data as { type?: string }).type === "unparseable_line")).toBe(true);
    expect((await channel.send("hello")).status).toBe("completed");
  }, 15_000);

  windowsOnly("counts only ten unparseable lines in a row as a lost connection, settling the turn once (W11-2, CH-1)", async () => {
    const { channel, events } = await setup();
    const survived = await channel.send("malformed-nine-then-ok");
    expect(survived.status).toBe("completed");
    const before = events.length;
    const result = await channel.send("malformed-ten");
    expect(result.status).toBe("interrupted");
    expect(result.error?.kind).toBe("transport");
    expect(result.error?.message).toContain("10 unparseable lines in a row");
    const errors = events.slice(before).filter((event) => event.type === "error").map((event) => event.data as NativeError);
    // Review 3 C3: the tenth line keeps its own diagnostic before the connection is lost.
    expect(errors.filter((error) => error.kind === "other")).toHaveLength(10);
    expect(errors.at(-1)?.kind).toBe("transport");
    expect(events.slice(before).filter((event) => event.type === "raw" && (event.data as { type?: string }).type === "unparseable_line")).toHaveLength(10);
    await channel.close();
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
    expect(events.filter((event) => event.type === "closed")).toHaveLength(1);
  }, 15_000);

  windowsOnly("records the whole redacted unparseable line and cuts only the error message (review 3 C2)", async () => {
    const { channel, events } = await setup();
    expect((await channel.send("malformed-long")).text).toBe("after long bad line");
    const raw = events.find((event) => event.type === "raw" && (event.data as { type?: string }).type === "unparseable_line")!.data as { text: string };
    expect(raw.text).toContain("y".repeat(40));
    expect(raw.text).not.toMatch(/sk-ant-a/);
    const error = events.find((event) => event.type === "error")!.data as NativeError;
    expect(error.message).not.toMatch(/sk-ant-a/);
    expect(error.message.endsWith("...")).toBe(true);
  }, 15_000);

  windowsOnly("settles a turn whose result line was unparseable once, and keeps the channel for the next turn (review 3 C1)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 50 });
    const lost = await channel.send("malformed-idle");
    expect(lost.status).toBe("failed");
    expect(lost.error).toMatchObject({ kind: "other", message: expect.stringContaining("no progress on the turn within 50 ms") });
    expect((await channel.send("hello")).status).toBe("completed");
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
    expect(events.some((event) => event.type === "closed")).toBe(false);
  }, 15_000);

  windowsOnly("stops a turn natively when it stays quiet after an unparseable line (review 3 C1)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 5_000 });
    const stopped = await channel.send("malformed");
    expect(stopped.status).toBe("failed");
    expect(stopped.error?.kind).toBe("other");
    expect((await channel.send("hello")).status).toBe("completed");
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
  }, 15_000);

  windowsOnly("keeps recovery armed through frames that belong to no turn (#96 C6)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 100, interruptTimeoutMs: 5_000 });
    const stopped = await channel.send("malformed-unrelated");
    expect(stopped.status).toBe("failed");
    expect(stopped.error?.kind).toBe("other");
    expect(events.some((event) => event.type === "error" && (event.data as NativeError).message.includes("no progress on the turn within 100 ms"))).toBe(true);
    expect((await channel.send("hello")).status).toBe("completed");
  }, 8_000);

  windowsOnly("keeps recovery armed through a subagent's output after the turn lost its result (#94 C11)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 100, interruptTimeoutMs: 5_000 });
    const started = Date.now();
    const stopped = await channel.send("malformed-auxiliary");
    // The fake's subagent writes for about 3 s; recovery must not wait for it to fall silent.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stopped.status).toBe("failed");
    expect(events.some((event) => event.type === "error" && (event.data as NativeError).message.includes("no progress on the turn within 100 ms"))).toBe(true);
    expect((await channel.send("hello")).status).toBe("completed");
  }, 8_000);

  windowsOnly("keeps a typed provider error and its metadata through recovery, with the diagnostic beside it (#94 C13)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 200 });
    const rate = await channel.send("malformed-rate");
    expect(rate.status).toBe("failed");
    expect(rate.error).toEqual({ kind: "rate_limit", message: "rate_limit_event: rejected", resetAt: new Date(1900000000 * 1000).toISOString() });
    const login = await channel.send("malformed-login-idle");
    expect(login.status).toBe("failed");
    expect(login.error?.kind).toBe("login_needed");
    const diagnostics = events.filter((event) => event.type === "error" && (event.data as NativeError).message.includes("no progress on the turn within 50 ms"));
    expect(diagnostics).toHaveLength(2);
    expect((await channel.send("hello")).status).toBe("completed");
  }, 15_000);

  windowsOnly("restarts the quiet window at each frame of the turn's own progress (#96 C6)", async () => {
    const { channel } = await setup({ badLineQuietMs: 100, interruptTimeoutMs: 5_000 });
    const done = await channel.send("malformed-then-progress");
    expect(done.status).toBe("completed");
    expect(done.text).toBe("progress finished");
  }, 8_000);

  windowsOnly("contains the channel when a recovery interrupt is never confirmed, and settles after containment (#96 C5)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 200 });
    const result = await channel.send("malformed-ignore-interrupt");
    // The turn may still be running natively, so it is not settled as an ordinary failure on a live channel.
    expect(result.status).toBe("interrupted");
    expect(result.error?.kind).toBe("transport");
    const closed = events.find((event) => event.type === "closed")?.data as { containmentStopped?: boolean } | undefined;
    expect(closed?.containmentStopped).toBe(true);
    expect((await channel.send("hello")).status).toBe("interrupted");
  }, 15_000);

  windowsOnly("keeps a typed provider error on the turn when recovery's interrupt is never confirmed (#94 C17)", async () => {
    const { channel, events } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 200 });
    const result = await channel.send("malformed-rate-ignore-interrupt");
    expect(result.status).toBe("interrupted");
    expect(result.error).toEqual({ kind: "rate_limit", message: "rate_limit_event: rejected", resetAt: new Date(1900000000 * 1000).toISOString() });
    // The transport diagnostic stays on the channel's own error and close events.
    expect(events.some((event) => event.type === "error" && (event.data as NativeError).kind === "transport")).toBe(true);
    const closed = events.find((event) => event.type === "closed")?.data as { reason?: NativeError; containmentStopped?: boolean } | undefined;
    expect(closed?.reason?.kind).toBe("transport");
    expect(closed?.containmentStopped).toBe(true);
  }, 15_000);

  windowsOnly("reports failed containment over an earlier typed provider error (#94 C17)", async () => {
    const original = managedProcesses.spawnManagedProcess;
    const injected = vi.spyOn(managedProcesses, "spawnManagedProcess").mockImplementationOnce(async (options) => {
      const child = await original(options);
      return { ...child, close: async () => { await child.close(); throw new Error("injected containment uncertainty"); } };
    });
    try {
      const { channel } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 200 });
      const result = await channel.send("malformed-rate-ignore-interrupt");
      // Native work may still be running, so the turn must not read as a rate limit to wait out.
      expect(result.error?.kind).toBe("transport");
      expect(result.error?.message).toContain("containment failed");
    } finally { injected.mockRestore(); }
  }, 15_000);

  windowsOnly("marks a missing cost boundary when recovery settles a turn without a usable total (#96 C7)", async () => {
    const { channel } = await setup({ badLineQuietMs: 50, interruptTimeoutMs: 50 });
    expect((await channel.send("one")).usage?.costUsd).toBeCloseTo(0.03, 6);
    expect((await channel.send("malformed-idle-cost")).status).toBe("failed");
    // This total includes the lost turn's cost, so it only restores the baseline.
    expect((await channel.send("two")).usage?.costUsd).toBeUndefined();
    expect((await channel.send("three")).usage?.costUsd).toBeCloseTo(0.03, 6);
  }, 15_000);

  windowsOnly("uses only the main conversation for the meter and preserves native terminal/cache usage", async () => {
    const { channel, events } = await setup();
    const result = await channel.send("meters");
    expect(result.contextTokens).toBe(22);
    expect(result.usage?.inputTokens).toBe(70);
    expect(result.usage?.cachedInputTokens).toBe(40);
    expect(result.usage?.raw.cache_creation).toEqual({ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20 });
    expect(events.some((event) => event.type === "usage" && (event.data as { scope: string }).scope === "auxiliary")).toBe(true);
  }, 15_000);

  windowsOnly("keeps rate limit, context overflow, login and refusal distinct without restarting", async () => {
    const { channel } = await setup();
    for (const [prompt, kind, prose] of [["rate", "rate_limit", "API Error: rate limit; try after reset"], ["context", "context_overflow", "API Error: prompt is too long"], ["login", "login_needed", "Please login to Claude Code"]]) {
      const result = await channel.send(prompt);
      expect(result.status).toBe("failed");
      expect(result.error?.kind).toBe(kind);
      expect(result.error?.message).toBe(prose);
    }
    const refused = await channel.send("refusal");
    expect(refused.status).toBe("completed");
    expect(refused.refusal).toBe(true);
    expect(refused.error).toBeUndefined();
    expect((await channel.send("still alive")).text).toContain("turn 5");
  }, 15_000);

  windowsOnly("leaves missing usage unknown and does not substitute estimated tokens", async () => {
    const { channel } = await setup();
    const result = await channel.send("unknown-usage");
    // Review 3 C1 on #103: a failed spawn also leaves usage undefined, so the turn must complete.
    expect(result).toMatchObject({ status: "completed", text: "No usage available" });
    expect(result.usage).toBeUndefined();
  }, 15_000);

  windowsOnly("settles a stream death mid-tool call as interrupted and preserves partial files", async () => {
    const { channel, events, cwd } = await setup();
    const result = await channel.send("die");
    expect(result.status).toBe("interrupted");
    expect(result.error?.kind).toBe("transport");
    expect(await readFile(join(cwd, "partial.txt"), "utf8")).toBe("partial edit\n");
    expect(events.filter((event) => event.type === "tool_call")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
  }, 15_000);

  windowsOnly("interrupts after a partial edit without freshening the session or replaying", async () => {
    const { channel, events, cwd } = await setup();
    const stopped = channel.send("partial");
    await until(() => events.some((event) => event.type === "tool_call"));
    await channel.interrupt();
    const partial = await stopped;
    expect(partial.status).toBe("interrupted");
    expect(await readFile(join(cwd, "partial.txt"), "utf8")).toBe("partial edit\n");
    const next = await channel.send("new explicit instruction");
    expect(next.sessionId).toBe(partial.sessionId);
    expect(next.text).toContain("turn 2");
    expect(next.text).toContain("earlier=partial");
  }, 15_000);

  windowsOnly("ends an unresponsive native stop and settles pending work once", async () => {
    const { channel, events } = await setup({ interruptTimeoutMs: 30 });
    const pending = channel.send("ignore-interrupt");
    await until(() => events.some((event) => event.type === "tool_call"));
    await channel.interrupt();
    expect((await pending).status).toBe("interrupted");
    await channel.close();
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
  }, 15_000);

  windowsOnly("never answers an approval without an explicit response and drops stopped request ids", async () => {
    const { channel, events, cwd } = await setup();
    const pending = channel.send("approval");
    await until(() => events.some((event) => event.type === "approval"));
    const requestId = (events.find((event) => event.type === "approval")!.data as { request_id: string }).request_id;
    await expect(readFile(join(cwd, "approval-response.json"))).rejects.toThrow();
    await channel.interrupt();
    expect((await pending).status).toBe("interrupted");
    await expect(channel.respondApproval(requestId, { behavior: "allow" })).rejects.toThrow("no longer open");
    const next = channel.send("approval");
    await until(() => events.filter((event) => event.type === "approval").length === 2);
    const newRequest = (events.filter((event) => event.type === "approval")[1].data as { request_id: string }).request_id;
    const answer = { behavior: "deny", message: "Owner says no" };
    await channel.respondApproval(newRequest, answer);
    expect((await next).text).toBe("Explicit owner denied");
    expect(JSON.parse(await readFile(join(cwd, "approval-response.json"), "utf8"))).toEqual(answer);
  }, 15_000);

  windowsOnly("emits text deltas without replaying the completed assistant text", async () => {
    const { channel, events } = await setup();
    expect((await channel.send("partial-events")).text).toBe("first second");
    expect(events.filter((event) => event.type === "text").map((event) => event.data)).toEqual(["first ", "second"]);
  }, 15_000);
  // M1-AC4 / M1-AC5 faults, through test/fakes/claude.mjs. Every frame is synthetic: no claude recordings exist yet (blocker B4).
  // Each test below that reads a claude frame or message (login, model change, background result, unknown frames, the managed-settings
  // refusal, the init permission mode, the cut-off line) must be re-run with the frames copied from section 5.1 C's recordings when they land.
  const errorsOf = (events: ChannelEvent[]) => events.filter((event) => event.type === "error").map((event) => event.data as NativeError);
  const rawOf = (events: ChannelEvent[], type: string) => events.filter((event) => event.type === "raw" && (event.data as { type?: string }).type === type);

  it("bounds --version at 10 s and names the oldest claude (CH-2)", () => {
    expect(VERSION_TIMEOUT_MS).toBe(10_000);
    expect(OLDEST_CLAUDE).toBe("2.1.277");
  });

  // #111 C13: the probe's stdin stays open until exit or the deadline, so the supervisor's 2 s close grace never cuts it short.
  windowsOnly("gives --version its whole deadline: a late answer counts, and a hang gets the timeout line", async () => {
    const fake = resolve("test/fakes/claude.mjs");
    expect(await claudeVersionProblem({ file: process.execPath, args: [fake, "--fake-version-delay", "3000"] }, tmpdir(), 8_000)).toBeUndefined();
    const started = Date.now();
    expect(await claudeVersionProblem({ file: process.execPath, args: [fake, "--fake-version-hang"] }, tmpdir(), 4_000)).toBe("claude --version gave no answer in 4 s");
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_900);
  }, 30_000);

  // #111 C17 (HOST-2): at the deadline the probe's tree is killed with no grace, so the 2 s close grace never follows it.
  windowsOnly("ends a hanging --version within its deadline plus a small margin, counted from the launch", async () => {
    const real = managedProcesses.spawnManagedProcess;
    let launched = 0;
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockImplementation(async (options) => {
      const child = await real(options); launched = performance.now(); return child;
    });
    try {
      expect(await claudeVersionProblem({ file: process.execPath, args: [resolve("test/fakes/claude.mjs"), "--fake-version-hang"] }, tmpdir(), 500)).toBe("claude --version gave no answer in 0.5 s");
      expect(performance.now() - launched).toBeLessThan(500 + 1_500);
    } finally { spawn.mockRestore(); }
  }, 30_000);

  windowsOnly("ends a --version that never exits, and the soldier does not start (M1-AC4)", async () => {
    const started = Date.now();
    expect(await claudeVersionProblem({ file: process.execPath, args: [resolve("test/fakes/claude.mjs"), "--fake-version-hang"] }, tmpdir(), 300)).toBe("claude --version gave no answer in 0.3 s");
    expect(Date.now() - started).toBeLessThan(8_000);
    const { channel, events } = await setup({ versionTimeoutMs: 300, fakeArgs: ["--fake-version-hang"] });
    const result = await channel.send("hello");
    expect(result.status).toBe("interrupted");
    expect(result.error).toEqual({ kind: "other", message: "claude --version gave no answer in 0.3 s" });
    expect(events.some((event) => event.type === "raw" && (event.data as { type?: string }).type === "system")).toBe(false);
  }, 15_000);

  const withPath = (...entries: string[]): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path")), PATH: entries.join(delimiter) });
  async function fakeClaudeIn(directory: string, body: string): Promise<string> {
    await mkdir(directory, { recursive: true });
    const file = join(directory, process.platform === "win32" ? "claude.cmd" : "claude");
    await writeFile(file, process.platform === "win32" ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`);
    if (process.platform !== "win32") await chmod(file, 0o755);
    return file;
  }

  it("resolves claude once on PATH outside the soldier's folder, and refuses an unvalidated target (CH-1)", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sa-claude-launch-")); folders.push(cwd);
    const outside = await mkdtemp(join(tmpdir(), "sa-claude-trusted-")); folders.push(outside);
    const local = join(cwd, "bin");
    await fakeClaudeIn(local, "exit 0");
    const trusted = await fakeClaudeIn(outside, "exit 0");
    const launch = await resolveClaudeLaunch(undefined, cwd, withPath("bin", "", local, join(outside, "missing"), outside));
    if (typeof launch === "string") throw new Error(launch);
    expect(launch.file.toLowerCase()).toBe(trusted.toLowerCase()); // PATHEXT's own case
    expect(launch.dropped).toEqual(["bin", "", local, join(outside, "missing")]);
    expect(launch.env.PATH).toBe(outside);
    if (process.platform === "win32") expect(launch.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(await resolveClaudeLaunch(undefined, cwd, withPath("bin", local))).toMatch(/not found on PATH/);
    const dotted = join(cwd, "..tools"); // inside the folder, though its name starts with ".."
    await fakeClaudeIn(dotted, "exit 0");
    expect(await resolveClaudeLaunch(undefined, cwd, withPath(dotted))).toMatch(/not found on PATH/);
    expect(await resolveClaudeLaunch({ file: "claude" }, cwd, withPath(outside))).toMatch(/not an absolute path/);
  });

  windowsOnly("starts the probe and the session from the same validated claude and environment (CH-1)", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sa-claude-launch-")); folders.push(cwd);
    const outside = await mkdtemp(join(tmpdir(), "sa-claude-trusted-")); folders.push(outside);
    const log = join(outside, "starts.log"); const marker = join(cwd, "local-ran");
    const local = join(cwd, "bin");
    await fakeClaudeIn(local, `echo ran>"${marker}"`);
    const trusted = await fakeClaudeIn(outside, `echo %~f0^|%PATH%>>"${log}"\r\n"${process.execPath}" "${resolve("test/fakes/claude.mjs")}" %*`);
    const events: ChannelEvent[] = [];
    const channel = new ClaudeChannel({ cwd, model: "fake-model", instructions: "x", onEvent: (event) => events.push(event), env: withPath(local, outside) });
    channels.push(channel);
    expect((await channel.send("hello")).status).toBe("completed");
    expect((await readFile(log, "utf8")).trim().split(/\r?\n/)).toEqual([`${trusted}|${outside}`, `${trusted}|${outside}`]);
    expect(events.find((event) => event.type === "raw" && (event.data as { type?: string }).type === "path")?.data).toEqual({ type: "path", dropped: [local] });
    const refusedEvents: ChannelEvent[] = [];
    const refused = new ClaudeChannel({ cwd, model: "fake-model", instructions: "x", onEvent: (event) => refusedEvents.push(event), env: withPath(local) });
    channels.push(refused);
    expect((await refused.send("hello")).error?.kind).toBe("other");
    await until(() => refusedEvents.some((event) => event.type === "closed"));
    expect(refusedEvents.find((event) => event.type === "closed")?.data).toMatchObject({ refusedStart: true });
    await expect(readFile(marker)).rejects.toThrow();
  }, 30_000);

  windowsOnly("opens no session for a claude older than the oldest, and it is not a crash (CH-2, M1-AC4)", async () => {
    const { channel, events } = await setup({ fakeArgs: ["--fake-version", "2.1.276"] });
    const result = await channel.send("hello");
    expect(result.status).toBe("interrupted");
    expect(result.error).toEqual({ kind: "other", message: `claude 2.1.276 is older than ${OLDEST_CLAUDE}; update claude` });
    expect(errorsOf(events).map((error) => error.kind)).toEqual(["other"]);
    await until(() => events.some((event) => event.type === "closed"));
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ refusedStart: true, containmentStopped: true });
    const { channel: oldest } = await setup({ fakeArgs: ["--fake-version", OLDEST_CLAUDE] });
    expect((await oldest.send("hello")).status).toBe("completed");
    const { channel: newer } = await setup({ fakeArgs: ["--fake-version", "2.2.0"] });
    expect((await newer.send("hello")).status).toBe("completed");
  }, 30_000);

  windowsOnly("treats a start that managed settings refuse as a refused start, not a crash (PO-1, M1-AC4)", async () => {
    const { channel, events } = await setup({ autonomy: "full", fakeArgs: ["--fake-refuse-managed"] });
    const result = await channel.send("hello");
    expect(result.status).toBe("interrupted");
    expect(result.error?.kind).toBe("other");
    expect(result.error?.message).toContain("claude can't start at full: your organization's managed settings refuse it");
    expect(result.error?.message).toContain("disableBypassPermissionsMode");
    expect(result.error?.message).toContain("lower its autonomy");
    expect(rawOf(events, "stderr")).not.toHaveLength(0);
    await until(() => events.some((event) => event.type === "closed"));
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ refusedStart: true });
  }, 15_000);

  windowsOnly("still reads the refusal on stderr when a paused channel's CLI exits (PO-1 with PO-7's pause)", async () => {
    const { channel, events } = await setup({ autonomy: "full", fakeArgs: ["--fake-refuse-managed"] });
    channel.pause();
    const result = await channel.send("hello");
    expect(result.error?.message).toContain("disableBypassPermissionsMode");
    await until(() => events.some((event) => event.type === "closed"));
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ refusedStart: true });
  }, 15_000);

  it("ends a turn only on a result that names its message in either field (CH-2, M1-AC4)", async () => {
    const { events, emit, send } = await s6Protocol();
    const { pending, id } = await send("scoped");
    emit({ type: "result", subtype: "success", result: "names nothing", total_cost_usd: 5, usage: { input_tokens: 1, output_tokens: 1 } });
    emit({ type: "result", subtype: "success", result: "named", user_message_uuids: ["another-message"], user_message_uuid: id, total_cost_usd: 0.03, usage: { input_tokens: 3, output_tokens: 1 } });
    const result = await pending;
    expect(result).toMatchObject({ status: "completed", text: "named" });
    expect(result.usage?.costUsd).toBeCloseTo(0.03);
    expect(rawOf(events, "result_ignored")).toHaveLength(1);
  });

  it("sends each message with Claude's native priority later (CH-2)", async () => {
    const { emit, send, sent } = await s6Protocol();
    const { pending, id } = await send("queued");
    expect(sent.find((frame) => frame.type === "user")).toMatchObject({ uuid: id, priority: "later" });
    emit({ type: "result", subtype: "success", user_message_uuid: id, result: "done" });
    expect((await pending).status).toBe("completed");
  });

  it("surfaces claude's API retry as a notice, not an error, and the turn then completes (CH-2, M1-AC4)", async () => {
    const { events, emit, send } = await s6Protocol();
    const { pending, id } = await send("retried");
    emit({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1200, error_status: 529, error: "overloaded" });
    emit({ type: "result", subtype: "success", user_message_uuid: id, result: "done", total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 1 } });
    expect(await pending).toMatchObject({ status: "completed", text: "done" });
    expect(events.filter((event) => event.type === "retry").map((event) => event.data)).toEqual([{ attempt: 2, maxRetries: 10, retryDelayMs: 1200, errorStatus: 529, error: "overloaded" }]);
    expect(errorsOf(events)).toHaveLength(0);
  });

  windowsOnly("a retry from the fake ends in its own result (CH-2)", async () => {
    const { channel, events } = await setup();
    expect(await channel.send("retry")).toMatchObject({ status: "completed", text: "after retry" });
    expect(events.filter((event) => event.type === "retry")).toHaveLength(1);
  }, 15_000);

  it("opens no session when the version probe's processes cannot be confirmed stopped (CH-2, fail closed)", async () => {
    const versionOutput = new PassThrough();
    versionOutput.end("2.1.295 (Claude Code)\n");
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
      pid: 3, stdin: new PassThrough(), stdout: versionOutput, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => { throw new Error("descendants still running"); },
    });
    const events: ChannelEvent[] = [];
    const channel = new ClaudeChannel({ cwd: tmpdir(), model: "probe", instructions: "probe", onEvent: (event) => events.push(event), command: { file: process.execPath } });
    channels.push(channel);
    const result = await channel.send("hello");
    expect(result.status).toBe("interrupted");
    expect(result.error).toMatchObject({ kind: "transport", message: expect.stringContaining("probe containment failed: descendants still running") });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ containmentStopped: false, refusedStart: false });
  });

  it("keeps containment unconfirmed when the probe's supervisor fails to start (#111 C12)", async () => {
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockRejectedValueOnce(Object.assign(new Error("Windows supervisor exited before launch"), { containmentFailed: true }));
    const events: ChannelEvent[] = [];
    const channel = new ClaudeChannel({ cwd: tmpdir(), model: "probe", instructions: "probe", onEvent: (event) => events.push(event), command: { file: process.execPath } });
    channels.push(channel);
    expect((await channel.send("hello")).error).toMatchObject({ kind: "transport", message: expect.stringContaining("probe containment failed: Windows supervisor exited before launch") });
    await until(() => events.some((event) => event.type === "closed"));
    expect(spawn).toHaveBeenCalledTimes(1);
    spawn.mockRestore();
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ containmentStopped: false, refusedStart: false });
  });

  it("treats a session launch the driver refuses after the probe as a refused start, and a containment failure as transport (#111 C10, C11, PO-1)", async () => {
    const run = async (failure: Error) => {
      const versionOutput = new PassThrough();
      versionOutput.end("2.1.295 (Claude Code)\n");
      const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
        pid: 3, stdin: new PassThrough(), stdout: versionOutput, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [],
      }).mockRejectedValueOnce(failure);
      const events: ChannelEvent[] = [];
      const channel = new ClaudeChannel({ cwd: tmpdir(), model: "probe", instructions: "probe", onEvent: (event) => events.push(event), command: { file: process.execPath } });
      channels.push(channel);
      const result = await channel.send("hello");
      await until(() => events.some((event) => event.type === "closed"));
      const [probe, session] = spawn.mock.calls.map(([options]) => options);
      spawn.mockRestore();
      return { result, closed: events.find((event) => event.type === "closed")?.data, probe, session };
    };
    const refused = await run(Object.assign(new Error("executable changed since it was checked"), { code: "EACCES", launchRefused: true }));
    expect(refused.result.error).toMatchObject({ kind: "other", message: expect.stringContaining("changed since it was checked") });
    expect(refused.closed).toMatchObject({ refusedStart: true });
    // C10: the probe and the session name the one identity the post office validated.
    expect(refused.probe?.identity).toBeTruthy();
    expect(refused.session?.identity).toBe(refused.probe?.identity);
    // #111 C12: a supervisor that started and failed leaves its cleanup unconfirmed, so the soldier stays down.
    const contained = await run(Object.assign(new Error("Windows supervisor exited before launch"), { containmentFailed: true }));
    expect(contained.result.error).toMatchObject({ kind: "transport", message: expect.stringContaining("containment failed to start: Windows supervisor exited before launch") });
    expect(contained.closed).toMatchObject({ refusedStart: false, containmentStopped: false });
  });

  // #111 C14: no session process starts when the multiline instruction file cannot be prepared, so it is a refused start.
  windowsOnly("treats a failure to prepare the instruction file as a refused start, not a crash", async () => {
    const versionOutput = new PassThrough();
    versionOutput.end("2.1.295 (Claude Code)\n");
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
      pid: 3, stdin: new PassThrough(), stdout: versionOutput, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [],
    });
    const blocker = await mkdtemp(join(tmpdir(), "sa-no-temp-")); folders.push(blocker);
    await writeFile(join(blocker, "file"), "");
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    const events: ChannelEvent[] = [];
    let channel: ClaudeChannel;
    let launches = 0;
    try {
      process.env.TEMP = process.env.TMP = join(blocker, "file", "below");
      channel = new ClaudeChannel({ cwd: blocker, model: "probe", instructions: "line one\nline two", onEvent: (event) => events.push(event), command: { file: process.execPath } });
      channels.push(channel);
      await until(() => events.some((event) => event.type === "closed"));
    } finally { launches = spawn.mock.calls.length; process.env.TEMP = saved.TEMP; process.env.TMP = saved.TMP; spawn.mockRestore(); }
    expect(launches).toBe(1);
    expect(events.find((event) => event.type === "error")?.data).toMatchObject({ kind: "other" });
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ refusedStart: true, containmentStopped: true });
  });

  // #111 C18: the folder exists and the write fails; the start is still refused, and close removes the folder.
  windowsOnly("refuses the start and removes the folder when the instruction file's write fails", async () => {
    const versionOutput = new PassThrough();
    versionOutput.end("2.1.295 (Claude Code)\n");
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
      pid: 3, stdin: new PassThrough(), stdout: versionOutput, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [],
    });
    const write = vi.mocked(writeFile);
    const realWrite = write.getMockImplementation()!;
    let folder = "";
    write.mockImplementation((async (path: Parameters<typeof writeFile>[0], ...rest: unknown[]) => {
      if (!/shadow-claude-instructions-/.test(String(path))) return (realWrite as (...args: unknown[]) => Promise<void>)(path, ...rest);
      folder = dirname(String(path));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }) as typeof writeFile);
    const events: ChannelEvent[] = [];
    let launches = 0;
    try {
      const cwd = await mkdtemp(join(tmpdir(), "sa-instruction-write-")); folders.push(cwd);
      const channel = new ClaudeChannel({ cwd, model: "probe", instructions: "line one\nline two", onEvent: (event) => events.push(event), command: { file: process.execPath } });
      channels.push(channel);
      await until(() => events.some((event) => event.type === "closed"));
    } finally { launches = spawn.mock.calls.length; spawn.mockRestore(); write.mockImplementation(realWrite); }
    expect(launches).toBe(1);
    expect(folder).not.toBe("");
    expect(events.find((event) => event.type === "error")?.data).toMatchObject({ kind: "other", message: expect.stringContaining("ENOSPC") });
    expect(events.find((event) => event.type === "closed")?.data).toMatchObject({ refusedStart: true, containmentStopped: true });
    await until(() => !existsSync(folder));
  });

  windowsOnly("a login needed keeps its kind whether the fake keeps running or exits after it (CH-2, M1-AC4)", async () => {
    const running = await setup();
    expect((await running.channel.send("login")).error?.kind).toBe("login_needed");
    expect((await running.channel.send("hello")).status).toBe("completed");
    const exiting = await setup();
    const result = await exiting.channel.send("login-exit");
    expect(result.error?.kind).toBe("login_needed");
    await until(() => exiting.events.some((event) => event.type === "closed"));
    expect(exiting.events.find((event) => event.type === "closed")?.data).toMatchObject({ reason: { kind: "login_needed" } });
    const after = await exiting.channel.send("again");
    expect(after.status).toBe("interrupted");
    expect(after.error?.kind).toBe("login_needed");
  }, 20_000);

  windowsOnly("logs a model change claude makes by itself and names the new model in the turn's usage (CH-2, M1-AC4)", async () => {
    const { channel, events } = await setup();
    const result = await channel.send("model-change");
    expect(result.status).toBe("completed");
    expect(rawOf(events, "model_changed").map((event) => event.data)).toEqual([{ type: "model_changed", from: "fake-claude", to: "fake-fallback" }]);
    expect(result.usage?.raw.model).toBe("fake-fallback");
    expect(errorsOf(events)).toHaveLength(0);
  }, 15_000);

  windowsOnly("a background task's follow-up result ends only its own message (CH-2, M1-AC4)", async () => {
    const { channel, events } = await setup();
    expect((await channel.send("background-start")).text).toBe("started a task");
    const next = await channel.send("background-next");
    expect(next).toMatchObject({ status: "completed", text: "own result" });
    expect(next.usage?.costUsd).toBeCloseTo(0.03);
    expect(rawOf(events, "result_ignored")).toHaveLength(2);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
  }, 15_000);

  windowsOnly("records unknown frames and unknown fields and changes nothing else (CH-1, M1-AC4)", async () => {
    const { channel, events } = await setup();
    const result = await channel.send("unknown-frames");
    expect(result).toMatchObject({ status: "completed", text: "known result", contextTokens: 10 });
    const raw = (predicate: (data: Record<string, unknown>) => boolean) => events.filter((event) => event.type === "raw" && predicate(event.data as Record<string, unknown>));
    expect(raw((data) => data.type === "hologram")).toHaveLength(1);
    expect(raw((data) => data.subtype === "from_the_future")).toHaveLength(1);
    expect(raw((data) => data.novel_field !== undefined)).toHaveLength(1);
    expect(raw((data) => data.new_result_field !== undefined)).toHaveLength(1);
    expect(events.filter((event) => event.type === "text").map((event) => event.data)).toEqual(["known frame"]);
    expect(errorsOf(events)).toHaveLength(0);
    expect(events.filter((event) => event.type === "closed")).toHaveLength(0);
  }, 15_000);

  windowsOnly("reads a last line cut off by the fake's exit as one malformed line (CH-1, M1-AC4)", async () => {
    const { channel, events } = await setup();
    const result = await channel.send("cutoff");
    expect(result.status).toBe("interrupted");
    expect(rawOf(events, "unparseable_line")).toHaveLength(1);
    expect(errorsOf(events).filter((error) => error.kind === "other")).toHaveLength(1);
  }, 15_000);

  windowsOnly("names both modes in one line when system/init reports another permission mode than the one passed (M1-AC5)", async () => {
    const { events, channel } = await setup({ autonomy: "auto", fakeArgs: ["--fake-mode", "plan"] });
    expect((await channel.send("hello")).status).toBe("completed");
    const mismatches = errorsOf(events).filter((error) => /permission mode/.test(error.message));
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0].message).toContain("plan");
    expect(mismatches[0].message).toContain("auto");
    const matching = await setup({ autonomy: "full" });
    expect((await matching.channel.send("hello")).status).toBe("completed");
    expect(errorsOf(matching.events)).toHaveLength(0);
  }, 15_000);

  it("passes exactly one permission mode per autonomy level and removes no tool or prompt (M1-AC5)", () => {
    const opts = { cwd: ".", model: "fake", instructions: "text", onEvent: () => {} };
    for (const [autonomy, mode] of [["supervised", "plan"], ["auto", "auto"], ["full", "bypassPermissions"]] as const) {
      const args = claudeChannelArgs({ ...opts, autonomy });
      expect(args.filter((arg) => arg === "--permission-mode")).toHaveLength(1);
      expect(args[args.indexOf("--permission-mode") + 1]).toBe(mode);
      for (const forbidden of ["--system-prompt", "--system-prompt-file", "--tools", "--allowedTools", "--disallowedTools", "--bare", "--dangerously-skip-permissions"]) expect(args).not.toContain(forbidden);
    }
  });

  describe("close modes (PO-7, PO-10)", () => {
    it("gives the CLI its exit grace on the owner's close", async () => {
      const { channel, send, closeChild } = await s6Protocol();
      void (await send()).pending.catch(() => {});
      await channel.close();
      expect(closeChild).toHaveBeenCalledTimes(1);
      expect(closeChild).toHaveBeenCalledWith({ grace: true });
    });

    it("ends the tree at once when the connection is lost, with no exit grace", async () => {
      const { channel, events, send, stdout, closeChild } = await s6Protocol();
      void (await send()).pending.catch(() => {});
      stdout.end(); // The CLI's output pipe is gone while the CLI may still be alive.
      await until(() => events.some((event) => event.type === "closed"));
      expect(closeChild).toHaveBeenCalledTimes(1);
      expect(closeChild).toHaveBeenCalledWith({ grace: false });
      await channel.close();
      expect(closeChild).toHaveBeenCalledTimes(1);
    });
  });

  describe("pause and resume (PO-7's backlog)", () => {
    const seen = (events: ChannelEvent[]) => events.filter((event) => event.type === "raw").map((event) => (event.data as { n?: number }).n).filter((n) => n !== undefined);
    const settle = () => new Promise((done) => setTimeout(done, 50));

    it("reads nothing while paused and delivers what the pipe held, in order, on resume", async () => {
      const { channel, events, emit, send } = await s6Protocol();
      void (await send()).pending.catch(() => {});
      emit({ type: "system", n: 1 });
      await until(() => seen(events).includes(1));
      channel.pause();
      emit({ type: "system", n: 2 }); emit({ type: "system", n: 3 });
      await settle();
      expect(seen(events)).toEqual([1]);
      channel.pause(); // idempotent
      emit({ type: "system", n: 4 });
      await settle();
      expect(seen(events)).toEqual([1]);
      channel.resume();
      await until(() => seen(events).length === 4);
      expect(seen(events)).toEqual([1, 2, 3, 4]);
      channel.resume(); // idempotent
      emit({ type: "system", n: 5 });
      await until(() => seen(events).length === 5);
    });

    it("applies a pause requested before the handshake finishes, without starving the handshake", async () => {
      const { channel, events, emit, send, stdout } = await s6Protocol();
      channel.pause();
      const { pending } = await send(); // send waits for initialize, whose reply must still be read
      void pending.catch(() => {});
      await until(() => stdout.isPaused());
      emit({ type: "system", n: 1 });
      await settle();
      expect(seen(events)).toEqual([]);
      channel.resume();
      await until(() => seen(events).length === 1);
    });

    const diagnostics = (events: ChannelEvent[]) => events.filter((event) => event.type === "raw" && (event.data as { type?: string }).type === "stderr").map((event) => (event.data as { text: string }).text);

    it("holds stderr with stdout, so diagnostics cannot grow the queue while paused", async () => {
      const { channel, events, send, stderr } = await s6Protocol();
      void (await send()).pending.catch(() => {});
      stderr.write("one");
      await until(() => diagnostics(events).length === 1);
      channel.pause();
      stderr.write("two"); stderr.write("three");
      await settle();
      expect(diagnostics(events)).toEqual(["one"]);
      expect(stderr.isPaused()).toBe(true);
      channel.resume();
      await until(() => diagnostics(events).join("") === "onetwothree");
    });

    it("holds stderr at once for a channel paused while it opens, before the handshake answers", async () => {
      const { channel, events, send, stderr } = await s6Protocol();
      channel.pause();
      stderr.write("early");
      const { pending } = await send();
      void pending.catch(() => {});
      await settle();
      expect(diagnostics(events)).toEqual([]);
      channel.resume();
      await until(() => diagnostics(events).join("") === "early");
    });

    it("resumes a paused stream when the channel closes, so the CLI can exit and its last frames are read", async () => {
      const { channel, events, emit, send, stdout, stderr } = await s6Protocol();
      void (await send()).pending.catch(() => {});
      channel.pause();
      expect(stdout.isPaused()).toBe(true);
      emit({ type: "system", n: 1 });
      await settle();
      expect(seen(events)).toEqual([]);
      await channel.close();
      expect(stdout.isPaused()).toBe(false);
      expect(stderr.isPaused()).toBe(false);
      channel.resume(); channel.pause(); // late calls on a closed channel change nothing
      expect(stdout.isPaused()).toBe(false);
    });
  });
});

describe("the Claude channel's tree (PO-9, PO-11)", () => {
  // The channel reads `claude --version` first (CH-2), which spawns once before the session does.
  const version = () => {
    const output = new PassThrough();
    output.end("2.1.295 (Claude Code)" + String.fromCharCode(10));
    return { pid: 2, stdin: new PassThrough(), stdout: output, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [] };
  };
  it("passes the driver's guardian identity and listing through", async () => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.request?.subtype === "initialize") stdout.write(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } })}\n`);
      }
    });
    const tree = [{ pid: 41, startTime: 1_795_000_000_001 }, { pid: 42, startTime: 1_795_000_000_002 }];
    const guardian = { pid: 40, startTime: 1_795_000_000_000 };
    const incomplete = { status: "incomplete" as const, reason: "the query failed", lastVerified: tree };
    let reply: typeof tree | typeof incomplete = tree; // The Linux driver's plain array, then Windows' typed listing.
    const injected = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce(version()).mockResolvedValueOnce({
      droppedPath: [], pid: 41, stdin, stdout, stderr, exited: new Promise(() => {}), close: async () => {}, guardian, list: async () => reply,
    });
    const channel = new ClaudeChannel({ cwd: tmpdir(), model: "synthetic", instructions: "", onEvent: () => {}, command: { file: process.execPath } });
    channels.push(channel);
    await until(() => channel.guardian !== undefined);
    injected.mockRestore();
    expect(await channel.list()).toEqual({ status: "listed", processes: tree });
    reply = incomplete;
    expect(await channel.list()).toEqual(incomplete);
    await until(() => channel.guardian !== undefined);
    expect(channel.guardian).toEqual(guardian);
  });

  it("reports an incomplete listing, never an empty one, where the driver can't list", async () => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const injected = vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce(version()).mockResolvedValueOnce({
      pid: 1, stdin, stdout, stderr, exited: new Promise(() => {}), close: async () => {}, droppedPath: [],
    });
    const channel = new ClaudeChannel({ cwd: tmpdir(), model: "synthetic", instructions: "", onEvent: () => {}, command: { file: process.execPath } });
    channels.push(channel);
    expect(await channel.list()).toEqual({ status: "incomplete", reason: CANNOT_LIST, lastVerified: [] });
    injected.mockRestore(); // After list(): the version probe and the session spawn have both used their mocks.
    expect(channel.guardian).toBeUndefined();
  });

  // A guardian is Windows' alone; Linux's containment has none, so `windowsOnly` (any containment) is too wide here.
  it.runIf(process.platform === "win32")("lists the real fake CLI under a live guardian on Windows", async () => {
    const { channel } = await setup();
    const { pid } = JSON.parse((await channel.send("inspect")).text) as { pid: number };
    const listing = await channel.list();
    expect(listing.status).toBe("listed");
    const listed = listing.status === "listed" ? listing.processes : [];
    expect(listed.find((entry) => entry.pid === pid)?.startTime).toBeGreaterThan(0);
    expect(channel.guardian?.pid).toBeGreaterThan(0);
    expect(() => process.kill(channel.guardian!.pid, 0)).not.toThrow();
    expect(listed.some((entry) => entry.pid === channel.guardian!.pid)).toBe(false);
  });
});

describe("the Claude channel's session services (PO-8, review 296 C4c)", () => {
  async function pluginChannel(servers: Record<string, unknown>) {
    const root = await mkdtemp(join(tmpdir(), "sa-claude-services-")); folders.push(root);
    await writeFile(join(root, ".lsp.json"), JSON.stringify(servers));
    const version = new PassThrough();
    version.end("2.1.295 (Claude Code)\n");
    vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
      pid: 2, stdin: new PassThrough(), stdout: version, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [],
    }).mockResolvedValueOnce({ pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exited: new Promise(() => {}), close: async () => {}, droppedPath: [] });
    const channel = new ClaudeChannel({ cwd: root, model: "synthetic", instructions: "", onEvent: () => {}, command: { file: process.execPath, args: ["--plugin-dir", root] } });
    channels.push(channel);
    return { root, channel };
  }

  it("reads the plugin folders once, as claude does at start", async () => {
    const { root, channel } = await pluginChannel({ ts: { command: "tsgo" } });
    expect((await channel.services()).map((one) => one.name)).toEqual(["ts"]);
    await writeFile(join(root, ".lsp.json"), JSON.stringify({ ts: { command: "tsgo" }, py: { command: "pyright" } }));
    expect((await channel.services()).map((one) => one.name)).toEqual(["ts"]);
  });

  it("reads again after a read that failed, never keeping it as no services", async () => {
    const read = vi.mocked(readFile), realRead = read.getMockImplementation()!;
    let failures = 0;
    read.mockImplementation((async (path: Parameters<typeof readFile>[0], ...rest: unknown[]) => {
      if (String(path).endsWith(".lsp.json") && !failures++) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return (realRead as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof readFile);
    try {
      const { channel } = await pluginChannel({ ts: { command: "tsgo" } });
      await expect(channel.services()).rejects.toThrow("EBUSY");
      expect((await channel.services()).map((one) => one.name)).toEqual(["ts"]);
    } finally { read.mockImplementation(realRead); }
  });
});
