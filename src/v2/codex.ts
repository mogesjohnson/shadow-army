import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { ChannelEvent, ChannelOptions, NativeChannel, NativeError, RetryNotice, TurnResult, TurnUsage } from "./channel.js";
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
/** CH-8: the codex version this adapter's frames were read from (spike S6, `codex app-server`). */
export const CODEX_FIXTURE_VERSION = "0.172.0";
/** How long a request to the app-server waits for its answer. */
const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_DRAIN_MS = 500;

export interface CodexChannelOptions extends ChannelOptions {
  /** CH-9: the thread a channel reopens with `thread/resume` after a crash, instead of starting one. */
  resumeThreadId?: string;
  /** The environment the launch target is resolved from (default: the post office's own). */
  env?: NodeJS.ProcessEnv;
  /** Test seam for the bound on each app-server request. */
  requestTimeoutMs?: number;
}

/** CH-7: codex's own sandbox, approval policy and approval reviewer for each autonomy level, the app-server form of v1's flags. */
export interface CodexAccess {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "on-request" | "never";
  approvalsReviewer: "user" | "auto_review";
}
export function codexThreadAccess(autonomy: ChannelOptions["autonomy"]): CodexAccess {
  // v1: full is `-s danger-full-access` with `approval_policy="never"`; auto is `--approve-for-me`, codex's automatic
  // review in the workspace-write sandbox; supervised is the read-only sandbox, and here each request reaches the owner (CH-6).
  if (autonomy === "full") return { sandbox: "danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" };
  if (autonomy === "auto") return { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
  return { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" };
}
const SANDBOX_TYPE: Record<CodexAccess["sandbox"], string> = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };

/** CH-3, CH-7: a thread's settings, on every start and resume. `developerInstructions` adds to codex's own; its base prompt is never replaced. */
export function codexThreadParams(options: ChannelOptions): Frame {
  return { cwd: options.cwd, model: options.model, ...codexThreadAccess(options.autonomy), developerInstructions: options.instructions };
}

/** CH-8: classify codex's `codexErrorInfo`; the vendor's message is kept word for word. */
export function codexNativeError(error: unknown): NativeError {
  const value = object(error);
  const details = string(value?.additionalDetails);
  const message = [string(value?.message) ?? "codex reported an error", details].filter(Boolean).join("\n");
  const info = value?.codexErrorInfo;
  const code = typeof info === "string" ? info : Object.keys(object(info) ?? {})[0];
  const status = number(object(Object.values(object(info) ?? {})[0])?.httpStatusCode);
  let kind: NativeError["kind"] = "other";
  if (code === "rateLimitExceeded" || code === "usageLimitExceeded" || status === 429) kind = "rate_limit";
  else if (code === "contextWindowExceeded") kind = "context_overflow";
  else if (code === "unauthorized" || status === 401) kind = "login_needed";
  return { kind, message };
}

const TOKEN_FIELDS = ["totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens"] as const;
type Tokens = Partial<Record<(typeof TOKEN_FIELDS)[number], number>>;
function tokens(value: unknown): Tokens | undefined {
  const entry = object(value);
  if (!entry || number(entry.inputTokens) === undefined || number(entry.outputTokens) === undefined) return undefined;
  return Object.fromEntries(TOKEN_FIELDS.flatMap((key) => number(entry[key]) === undefined ? [] : [[key, number(entry[key])!]]));
}
/** A running total less the one before it; undefined where any counter went down (the totals started over). */
function less(total: Tokens, before: Tokens): Tokens | undefined {
  const share: Tokens = {};
  for (const key of TOKEN_FIELDS) {
    if (total[key] === undefined || before[key] === undefined) continue;
    if (total[key]! < before[key]!) return undefined;
    share[key] = total[key]! - before[key]!;
  }
  return share;
}
const sum = (all: Tokens[]): Tokens => Object.fromEntries(TOKEN_FIELDS.flatMap((key) => all.every((entry) => entry[key] !== undefined) ? [[key, all.reduce((total, entry) => total + entry[key]!, 0)]] : []));
const ZERO: Tokens = Object.fromEntries(TOKEN_FIELDS.map((key) => [key, 0]));

/**
 * Section 5.1, CH-3: a turn's share of `thread/tokenUsage/updated`. codex's `total` is the thread's running total, so the
 * turn's share is the last total it reported less the total before the turn; where that baseline is unknown (the first
 * turn after a resume) it is the sum of the turn's `last` figures, one per model request. `inputTokens` already holds
 * `cachedInputTokens` and `outputTokens` holds `reasoningOutputTokens`, so the turn's tokens are input plus output.
 */
export function codexTurnShare(baseline: Tokens | undefined, total: Tokens | undefined, lasts: Tokens[]): { share: Tokens; source: string } | undefined {
  const fromTotal = baseline && total ? less(total, baseline) : undefined;
  if (fromTotal) return { share: fromTotal, source: "total_less_baseline" };
  return lasts.length ? { share: sum(lasts), source: "sum_of_last" } : undefined;
}

const versionParts = (text: string | undefined): number[] | undefined => text === undefined ? undefined : /(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number);
const isNewer = (found: number[], known: number[]): boolean => {
  for (let i = 0; i < 3; i++) if (found[i] !== known[i]) return found[i] > known[i];
  return false;
};
/** CH-8: each newer version is noticed once per post office, however many channels connect with it. */
const noticedVersions = new Set<string>();

/** CH-6: codex's requests for the owner. Each is relayed word for word, and only the owner's answer goes back. */
const OWNER_REQUESTS = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request", "applyPatchApproval", "execCommandApproval"]);
/** Items that are the turn's own words, not a tool. */
const MESSAGE_ITEMS = new Set(["userMessage", "agentMessage", "reasoning"]);
