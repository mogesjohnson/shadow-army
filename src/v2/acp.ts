import type { ChannelOptions, NativeError } from "./channel.js";

/** One ACP (JSON-RPC 2.0) frame, and readers that keep only a value of the expected type. */
export type Frame = Record<string, unknown>;
export const object = (value: unknown): Frame | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Frame : undefined;
export const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
export const string = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
/** CH-8: one unparseable line is an error and the session carries on; this many in a row is a lost connection. */
export const MAX_BAD_LINES_IN_A_ROW = 10;
/** ACP: the client answers each open permission request of a cancelled turn with this outcome. */
export const CANCELLED_OUTCOME = { outcome: { outcome: "cancelled" } } as const;

/** CH-8: classify an ACP agent's JSON-RPC error; the vendor's message is kept word for word. */
export function acpNativeError(cli: string, error: unknown): NativeError {
  const value = object(error);
  const data = value?.data === undefined ? undefined : typeof value.data === "string" ? value.data : JSON.stringify(value.data);
  const message = [string(value?.message) ?? `${cli} reported an error`, data].filter(Boolean).join("\n");
  let kind: NativeError["kind"] = "other";
  if (/rate.?limit|too many requests|\b429\b|quota|usage limit/i.test(message)) kind = "rate_limit";
  else if (/context (window|length)|maximum context|prompt is too long|too many tokens/i.test(message)) kind = "context_overflow";
  else if (/authenticat|unauthori[sz]ed|\b401\b|\bnot (logged|signed) in\b|\b(log|sign) ?in (required|again)\b/i.test(message)) kind = "login_needed";
  return { kind, message };
}

export interface AcpChannelOptions extends ChannelOptions {
  /** CH-9: the session a channel reopens after a crash, instead of starting one. */
  resumeSessionId?: string;
  /** The environment the launch target is resolved from (default: the post office's own). */
  env?: NodeJS.ProcessEnv;
  /** Test seam for the bound on each setup request. */
  requestTimeoutMs?: number;
}
