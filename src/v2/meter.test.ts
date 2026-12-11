import { describe, expect, it } from "vitest";
import type { ChannelEvent } from "./channel.js";
import { agyContextTokens, agyUsageEvent, DEFAULT_HANDOFF_LINE, handoffLineFor, meterAfter, meterOf, readMeter, trackAfter, type MeterTrack } from "./meter.js";

const usage = (data: Record<string, unknown>): ChannelEvent => ({ type: "usage", data });
const main = (contextTokens: number, extra: Record<string, unknown> = {}) => usage({ scope: "main", contextTokens, raw: {}, ...extra });
const at = (tokens: number, line?: number) => readMeter({ contextTokens: tokens }, line)!;

describe("the context meter (SES-2, SES-3, M4-AC1)", () => {
  it("defaults the handoff line to 180k", () => {
    expect(DEFAULT_HANDOFF_LINE).toBe(180_000);
    expect(at(0).handoffLine).toBe(180_000);
  });

  it("reads nothing before the channel reports a size", () => {
    expect(readMeter({})).toBeUndefined();
    expect(meterOf([])).toEqual({});
  });

  it("follows the latest main request, up and down", () => {
    expect(meterOf([main(40_000), main(90_000), main(30_000)])).toEqual({ contextTokens: 30_000 });
  });

  it("leaves agy at 18,415 after an agent_response of 10,302 input and 8,113 cached, then a checkpoint of 116", () => {
    const response = { type: "agent_response", status: "DONE", inputTokens: 10_302, cacheReadTokens: 8_113 };
    const checkpoint = { type: "checkpoint", status: "DONE", inputTokens: 116 };
    expect(agyContextTokens(response)).toBe(18_415);
    expect(agyContextTokens(checkpoint)).toBeUndefined();
    expect(meterOf([agyUsageEvent(response), agyUsageEvent(checkpoint)]).contextTokens).toBe(18_415);
  });

  it("keeps agy's last reading when cacheReadTokens is missing or malformed", () => {
    const full = { type: "agent_response", status: "DONE", inputTokens: 18_415, cacheReadTokens: 0 };
    const partial = { type: "agent_response", status: "DONE", inputTokens: 10_302 };
    const bad = { type: "agent_response", status: "DONE", inputTokens: 10_302, cacheReadTokens: "8113" as unknown as number };
    expect(agyContextTokens(partial)).toBeUndefined();
    expect(agyContextTokens(bad)).toBeUndefined();
    expect(meterOf([agyUsageEvent(full), agyUsageEvent(partial), agyUsageEvent(bad)]).contextTokens).toBe(18_415);
  });

  it("keeps agy ACP's usage_update.used (17,454 of 1,048,576) after a prompt-result turn usage", () => {
    const acp = usage({ scope: "main", contextTokens: 17_454, contextWindow: 1_048_576, raw: { used: 17_454, size: 1_048_576 } });
    const turn = usage({ scope: "turn", raw: { inputTokens: 900, outputTokens: 40 } });
    const meter = meterOf([acp, turn]);
    expect(meter.contextTokens).toBe(17_454);
    expect(meter.contextWindow).toBe(1_048_576);
  });

  it("ignores an agy agent_response step that has not reached DONE", () => {
    expect(agyContextTokens({ type: "agent_response", status: "RUNNING", inputTokens: 5 })).toBeUndefined();
  });

  it("leaves a claude subagent's message at the main conversation's size", () => {
    const meter = meterOf([main(52_000), usage({ scope: "auxiliary", raw: { input_tokens: 900_000 } })]);
    expect(meter.contextTokens).toBe(52_000);
  });

  it("is not moved by auxiliary or per-turn usage, other events, or malformed data", () => {
    const start = { contextTokens: 10_000 };
    for (const event of [
      usage({ scope: "auxiliary", contextTokens: 99_999 }),
      usage({ scope: "turn", inputTokens: 99_999, contextTokens: 99_999 }),
      usage({ scope: "main", contextWindow: 0 }),
      usage({ scope: "main" }),
      usage({ scope: "main", contextTokens: -1 }),
      usage({ scope: "main", contextTokens: "9" }),
      usage(null),
      { type: "text", data: "x" } as ChannelEvent,
    ]) expect(meterAfter(start, event)).toBe(start);
  });

  it("keeps the window the CLI reports, for the share of the window", () => {
    const meter = meterOf([main(100_000, { contextWindow: 200_000 }), main(110_000)]);
    expect(readMeter(meter)!.windowFraction).toBeCloseTo(0.55);
    expect(readMeter({ contextTokens: 5 })!.windowFraction).toBeUndefined();
  });

  it("takes claude's window from its turn event, and a window sent without a size", () => {
    const meter = meterOf([main(142_000), usage({ scope: "turn", contextWindow: 258_000, raw: {} })]);
    expect(meter).toEqual({ contextTokens: 142_000, contextWindow: 258_000 });
    expect(meterOf([usage({ scope: "turn", contextWindow: 9, inputTokens: 5 })])).toEqual({ contextWindow: 9 });
    expect(meterOf([main(100_000, { contextWindow: 200_000 }), main(110_000, { contextWindow: 0 })]).contextWindow).toBe(200_000);
  });

  it("steps at 30, 50, 70 and 90% of the default line, exactly at each boundary", () => {
    const cases: [number, number, boolean][] = [
      [0, 0, false], [53_999, 0, false], [54_000, 30, false], [89_999, 30, false],
      [90_000, 50, false], [125_999, 50, false], [126_000, 70, false], [161_999, 70, false],
      [162_000, 90, true], [180_000, 90, true], [250_000, 90, true],
    ];
    for (const [tokens, step, near] of cases) expect([tokens, at(tokens).step, at(tokens).nearHandoff]).toEqual([tokens, step, near]);
  });

  it("measures a handoff line that is not the default", () => {
    expect(at(30_000, 100_000).step).toBe(30);
    expect(at(29_999, 100_000).step).toBe(0);
    for (const [tokens, step] of [[49_999, 30], [50_000, 50], [69_999, 50], [70_000, 70]] as const) expect(at(tokens, 100_000).step).toBe(step);
    expect(at(89_999, 100_000)).toMatchObject({ step: 70, nearHandoff: false });
    expect(at(90_000, 100_000)).toMatchObject({ step: 90, nearHandoff: true });
    expect(at(90_000, 100_000).fraction).toBe(0.9);
    expect(at(90_000, 100_000).handoffLine).toBe(100_000);
    // 142k is near handoff on a 150k line but only at 70% of the default.
    expect(at(142_000, 150_000).nearHandoff).toBe(true);
    expect(at(142_000).nearHandoff).toBe(false);
  });

  it("uses the default for a line that is not a positive number", () => {
    for (const line of [0, -5, Number.NaN, Infinity]) expect(at(162_000, line)).toMatchObject({ handoffLine: 180_000, nearHandoff: true });
  });
});

describe("the handoff line per soldier (SES-8)", () => {
  it("takes the soldier's handoffAt, or the default when it has none that is positive", () => {
    expect(handoffLineFor(150_000)).toBe(150_000);
    for (const handoffAt of [undefined, 0, -1, Number.NaN, Infinity]) expect(handoffLineFor(handoffAt)).toBe(DEFAULT_HANDOFF_LINE);
  });

  it("stays below a reported window, and leaves a line already below it alone", () => {
    expect(handoffLineFor(250_000, 200_000)).toBe(199_999);
    expect(handoffLineFor(undefined, 128_000)).toBe(127_999);
    expect(handoffLineFor(150_000, 200_000)).toBe(150_000);
  });
});

describe("stale readings (review 278 C2)", () => {
  const fold = (steps: [ChannelEvent, string?][], start: MeterTrack = { meter: {}, ids: [] }) =>
    steps.reduce((track, [event, id]) => trackAfter(track, event, id), start);
  const raw: ChannelEvent = { type: "raw", data: {} };

  it("keeps a newer request's 165,000 when an older request's 142,000 arrives after it", () => {
    const track = fold([[raw, "msg_A"], [main(120_000), "msg_A"], [raw, "msg_B"], [main(165_000), "msg_B"], [main(142_000), "msg_A"]]);
    expect(track.meter.contextTokens).toBe(165_000);
    expect(readMeter(track.meter)!.nearHandoff).toBe(true);
  });

  it("takes a newer request's lower reading after a compaction", () => {
    const track = fold([[main(165_000), "msg_B"], [raw, "msg_C"], [main(40_000), "msg_C"]]);
    expect(track.meter.contextTokens).toBe(40_000);
    expect(readMeter(track.meter)!.nearHandoff).toBe(false);
  });

  it("takes readings without an identity in arrival order, and a repeat from the latest request", () => {
    expect(fold([[main(165_000)], [main(142_000)]]).meter.contextTokens).toBe(142_000);
    expect(fold([[main(100_000), "msg_A"], [main(101_000), "msg_A"]]).meter.contextTokens).toBe(101_000);
  });

  it("returns the same track when nothing changed", () => {
    const track = fold([[main(165_000), "msg_B"]]);
    expect(trackAfter(track, raw, "msg_B")).toBe(track);
    expect(trackAfter(track, { type: "text", data: "hi" })).toBe(track);
  });
});
