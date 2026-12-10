import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { ChannelEvent, ChannelOptions, NativeChannel, NativeError, TurnResult, TurnUsage } from "./channel.js";
import type { Identity } from "./contain/trees.js";
import type { TreeListing } from "./contain/windows.js";
import { redact } from "./logs.js";
import { resolveLaunch, spawnManagedProcess, type ManagedProcess } from "./processTree.js";

type Frame = Record<string, unknown>;
const object = (value: unknown): Frame | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Frame : undefined;
const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const string = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** CH-8: one unparseable line is an error and the session carries on; this many in a row is a lost connection. */
export const MAX_BAD_LINES_IN_A_ROW = 10;
const BAD_LINE_EXCERPT = 200;
/** CH-8: the grok version this adapter's frames were read from (probe P-1 and spike S6, `grok agent stdio`). */
export const GROK_FIXTURE_VERSION = "1.0.70";
/** How long a setup request (initialize, session/new, session/load) waits for its answer. A prompt waits for its turn. */
const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_DRAIN_MS = 500;
/** ACP: the client answers each open permission request of a cancelled turn with this outcome. */
export const CANCELLED_OUTCOME = { outcome: { outcome: "cancelled" } } as const;

export interface GrokChannelOptions extends ChannelOptions {
  /** CH-9: the session a channel reopens with `session/load` after a crash, instead of starting one. */
  resumeSessionId?: string;
  /** The environment the launch target is resolved from (default: the post office's own). */
  env?: NodeJS.ProcessEnv;
  /** Test seam for the bound on each setup request. */
  requestTimeoutMs?: number;
}

/** CH-4, CH-7: grok's permission flags for each autonomy level, as v1's `grokAccess` passes them for a turn that doesn't write. */
export function grokAgentFlags(autonomy: ChannelOptions["autonomy"]): string[] {
  if (autonomy === "full") return ["--always-approve"];
  if (autonomy === "auto") return ["--permission-mode", "auto"];
  return ["--permission-mode", "plan"];
}

/** CH-4: `grok agent <flags> stdio`, on every start and resume, so `~/.grok/config.toml`'s `permission_mode` never applies. */
export function grokArgs(options: Pick<ChannelOptions, "autonomy" | "command">): string[] {
  return [...(options.command?.args ?? []), "agent", ...grokAgentFlags(options.autonomy), "stdio"];
}

/** CH-8: classify a grok JSON-RPC error; the vendor's message is kept word for word. */
export function grokNativeError(error: unknown): NativeError {
  const value = object(error);
  const data = value?.data === undefined ? undefined : typeof value.data === "string" ? value.data : JSON.stringify(value.data);
  const message = [string(value?.message) ?? "grok reported an error", data].filter(Boolean).join("\n");
  let kind: NativeError["kind"] = "other";
  if (/rate.?limit|too many requests|\b429\b|quota|usage limit/i.test(message)) kind = "rate_limit";
  else if (/context (window|length)|maximum context|prompt is too long|too many tokens/i.test(message)) kind = "context_overflow";
  else if (/authenticat|unauthori[sz]ed|\b401\b|\bnot (logged|signed) in\b|\b(log|sign) ?in (required|again)\b/i.test(message)) kind = "login_needed";
  return { kind, message };
}

/**
 * Section 5.1, CH-4: a turn's figures from its prompt result's `_meta.usage`, one report per turn. grok's `inputTokens` is
 * taken to hold `cachedReadTokens`, as xAI's API counts prompt tokens, so the uncached input is the difference; the contract
 * fixture (VER-4) settles it. Nothing reported is "not reported", never a turn that cost nothing.
 */
export function grokTurnUsage(meta: unknown, model?: string): TurnUsage | undefined {
  const usage = object(object(meta)?.usage);
  if (!usage) return undefined;
  const input = number(usage.inputTokens), cached = number(usage.cachedReadTokens), output = number(usage.outputTokens);
  // A cost of 0 beside tokens is "not reported", never a free turn; only a field named in dollars is read.
  const cost = number(usage.costUsd) || undefined;
  if (input === undefined && output === undefined && cost === undefined) return undefined;
  // Where the cached figure is larger than the input, the input cannot hold it, so it is kept as reported.
  const holdsCached = input !== undefined && cached !== undefined && cached <= input;
  return {
    inputTokens: input === undefined ? undefined : holdsCached ? input - cached! : input,
    cachedInputTokens: cached,
    outputTokens: output,
    ...(cost === undefined ? {} : { costUsd: cost }),
    raw: { source: "prompt_result_meta", usage, inputHoldsCached: holdsCached, ...(model ? { model } : {}) },
  };
}

const versionParts = (text: string | undefined): number[] | undefined => text === undefined ? undefined : /(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number);
const isNewer = (found: number[], known: number[]): boolean => {
  for (let i = 0; i < 3; i++) if (found[i] !== known[i]) return found[i] > known[i];
  return false;
};
/** CH-8: each newer version is noticed once per post office, however many channels connect with it. */
const noticedVersions = new Set<string>();

interface PendingTurn {
  resolve: (result: TurnResult) => void;
  text: string;
  /** Set when `session/prompt` is sent: `session/load`'s replayed history before then is not this turn's. */
  prompted: boolean;
  stopped: boolean;
  contextTokens?: number;
}

/** CH-4: one long-lived `grok agent <flags> stdio` process speaking ACP, one session, one `session/prompt` per message. */
