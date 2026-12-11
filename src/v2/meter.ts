import type { ChannelEvent } from "./channel.js";

/** SES-3: the handoff line when the owner sets none. */
export const DEFAULT_HANDOFF_LINE = 180_000;
/** SES-2: the bar's colour steps, as percentages of the handoff line. SES-3's "near handoff" is the last. */
export const METER_STEPS = [30, 50, 70, 90] as const;
export type MeterStep = 0 | (typeof METER_STEPS)[number];

export interface Meter {
  /** The CLI's own figure for its latest main request; absent until the channel has reported one. */
  contextTokens?: number;
  /** The share of the window, only where the CLI reports its window (SES-2). */
  contextWindow?: number;
}

export interface MeterReading {
  contextTokens: number;
  handoffLine: number;
  /** The highest colour step reached: 0 below 30%. */
  step: MeterStep;
  /** SES-3: at 90% of the line or more. */
  nearHandoff: boolean;
  /** Context size over the handoff line, as a fraction; may pass 1. */
  fraction: number;
  /** Context size over the window, as a fraction, where the CLI reports one. */
  windowFraction?: number;
}

const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/**
 * SES-2: folds one channel event into the meter. Only a `usage` event of scope `main` moves it, with the context size
 * the channel itself computed from the CLI's own numbers (claude's last main-conversation assistant message, codex's
 * `last`, grok's `used`). `auxiliary` (a subagent's, codex's other threads') events, a `turn` event's totals (OBS-3), and
 * every other event type, never move the size; a reported window is kept from `main` and `turn` events. Returns the same object when nothing changed.
 */
export function meterAfter(meter: Meter, event: ChannelEvent): Meter {
  if (event.type !== "usage" || typeof event.data !== "object" || event.data === null) return meter;
  const data = event.data as Record<string, unknown>;
  if (data.scope !== "main" && data.scope !== "turn") return meter;
  // A window is the CLI's own report (claude gives it on its `turn` event, codex and grok on `main`); only `main` sets the size.
  const reported = number(data.contextWindow);
  const contextWindow = reported && reported > 0 ? reported : meter.contextWindow;
  const contextTokens = data.scope === "main" ? number(data.contextTokens) ?? meter.contextTokens : meter.contextTokens;
  if (contextTokens === meter.contextTokens && contextWindow === meter.contextWindow) return meter;
  return { ...(contextTokens === undefined ? {} : { contextTokens }), ...(contextWindow === undefined ? {} : { contextWindow }) };
}

/** Folds a soldier's events, oldest first. */
export function meterOf(events: Iterable<ChannelEvent>, start: Meter = {}): Meter {
  let meter = start;
  for (const event of events) meter = meterAfter(meter, event);
  return meter;
}

/** The step and "near handoff" for a context size; integer arithmetic so a boundary is exact. A line that is not positive uses the default. */
export function readMeter(meter: Meter, handoffLine: number = DEFAULT_HANDOFF_LINE): MeterReading | undefined {
  if (meter.contextTokens === undefined) return undefined;
  const line = Number.isFinite(handoffLine) && handoffLine > 0 ? handoffLine : DEFAULT_HANDOFF_LINE;
  const tokens = meter.contextTokens;
  let step: MeterStep = 0;
  for (const percent of METER_STEPS) if (tokens * 100 >= line * percent) step = percent;
  return {
    contextTokens: tokens,
    handoffLine: line,
    step,
    nearHandoff: step === 90,
    fraction: tokens / line,
    ...(meter.contextWindow ? { windowFraction: tokens / meter.contextWindow } : {}),
  };
}

/** One agy trajectory step, the fields SES-2 reads. */
export interface AgyStep {
  type: string;
  status?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
}

/**
 * SES-2, agy: the context size is the latest `agent_response` step to reach `DONE`: its input tokens plus its cache
 * reads (both must be valid counts). Any other step, a `checkpoint` included, is auxiliary and gives nothing. Wrap the result as a `main` usage
 * event to feed `meterAfter`.
 */
export function agyContextTokens(step: AgyStep): number | undefined {
  if (step.type !== "agent_response" || step.status !== "DONE") return undefined;
  const input = number(step.inputTokens);
  const cached = number(step.cacheReadTokens);
  // A missing or malformed count is no reading: the meter keeps its last value rather than drop to the input alone.
  return input === undefined || cached === undefined ? undefined : input + cached;
}

/** An agy step as a channel `usage` event: `main` for the step SES-2 reads, `auxiliary` for every other (a `checkpoint`'s included). */
export function agyUsageEvent(step: AgyStep): ChannelEvent {
  const contextTokens = agyContextTokens(step);
  return { type: "usage", data: contextTokens === undefined ? { scope: "auxiliary", raw: step } : { scope: "main", contextTokens, raw: step } };
}
