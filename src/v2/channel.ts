import type { Autonomy } from "../adapters/Adapter.js";
import type { ApplyResult } from "../workspace/apply.js";
import type { Identity } from "./contain/trees.js";
import type { TreeListing } from "./contain/windows.js";

export type NativeErrorKind = "rate_limit" | "context_overflow" | "login_needed" | "transport" | "other";
export interface NativeError {
  kind: NativeErrorKind;
  message: string;
  resetAt?: string;
}
/** One model's own figures for a turn, subagent models included (CH-2, OBS-3). */
export interface ModelUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  webSearchRequests?: number;
  costUsd?: number;
}
export interface TurnUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  /** Input written to the cache, where the CLI counts it apart from `inputTokens` (claude's `cache_creation_input_tokens`). */
  cacheCreationInputTokens?: number;
  /** True when some messages lacked a cache write: `cacheCreationInputTokens` is then only the known subtotal (CH-2). */
  cacheCreationPartial?: true;
  outputTokens?: number;
  costUsd?: number;
  costSource?: "native_cli_estimate";
  /** The turn's figures by model, where the CLI reports them; absent where it gives only main-loop figures. */
  models?: Record<string, ModelUsage>;
  raw: Record<string, unknown>;
}
/** What a turn with claims leaves in the soldier's worktree for the apply (B4) and the card. */
export interface WriteOutcome {
  worktree: string;
  branch: string;
  base: string;
  /** Short sha of the branch tip when it holds any change. */
  commit?: string;
  /** Full commit ID of the tip the audit committed; the apply uses it, never the movable branch name. */
  tip?: string;
  /** Full commit ID this turn started from: the previous turn's audited tip, or the base. Only `start..tip` is this turn's. */
  start: string;
  claims: string[];
  inScope: string[];
  /** Changed outside the claims and reverted. */
  outOfScope: string[];
  reverted: boolean;
  leaseLost: boolean;
  /** The owner's folder had uncommitted changes the worktree (made from HEAD) does not contain. */
  uncommittedIgnored: boolean;
  /** This turn's audited change: `git diff start tip` in the worktree, claimed files only. */
  diff: string;
  /** True only when the turn completed and passed the guard and the audit with a change to apply. */
  applicable: boolean;
  reason?: string;
  /** What B4 did with the change: the files now uncommitted in the owner's folder, or why none. Absent unless applicable. */
  apply?: ApplyResult;
}
export interface TurnResult {
  status: "completed" | "failed" | "interrupted";
  text: string;
  refusal: boolean;
  sessionId?: string;
  contextTokens?: number;
  usage?: TurnUsage;
  error?: NativeError;
  /** Office summaries are bounded independently of the native full reply retained in logs. */
  summary?: string;
  write?: WriteOutcome;
  /**
   * Something failed after the apply had already changed the owner's folder, so the turn is reported instead of thrown:
   * the session log could not be written, a later record step failed, or the other running turns' guards were not moved
   * past the apply. Reasons are joined with "; ". `write.apply` still says what the apply changed.
   */
  logFailure?: string;
}
/** The CLI is backing off before retrying its API call; not an error, the turn goes on (CH-2). */
export interface RetryNotice {
  attempt?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  errorStatus?: unknown;
  error?: unknown;
}
export interface ChannelEvent {
  type: "text" | "thinking" | "tool_call" | "tool_result" | "approval" | "usage" | "turn_end" | "error" | "retry" | "closed" | "raw";
  data: unknown;
}
export interface ChannelOptions {
  cwd: string;
  model: string;
  instructions: string;
  autonomy?: Autonomy;
  interruptTimeoutMs?: number;
  onEvent: (event: ChannelEvent) => void;
  /** A configured executable is also how fake CLIs are selected in tests. */
  command?: { file: string; args?: string[] };
}
export interface NativeChannel {
  send(text: string): Promise<TurnResult>;
  interrupt(): Promise<void>;
  respondApproval(requestId: string, response: unknown): Promise<void>;
  /**
   * PO-7's backlog: stop reading the soldier's output, so nothing more is parsed or buffered here
   * and the CLI's own pipe applies back-pressure. Idempotent. Optional so that channels built
   * as test doubles need not stub it; the post office calls it as `channel.pause?.()`.
   */
  pause?(): void;
  /** Reads on again. What was held in the pipe is delivered, in order. Idempotent. */
  resume?(): void;
  /** PO-9: the guardian holding the CLI's containment, once it has started. Optional: not every channel is contained. */
  readonly guardian?: Identity;
  /**
   * PO-11: the processes in the CLI's containment, each with its identity (on Windows, with the exact
   * FILETIME creation time as a string, never milliseconds alone). The post office calls it
   * as `channel.list?.()`. Missing evidence is "incomplete", never an empty list; where the platform's driver cannot
   * list at all, its reason is exactly `CANNOT_LIST` (review 296 C1).
   */
  list?(): Promise<TreeListing>;
  /** PO-8: settles once the CLI's own start (its handshake) is over, so a turn's start listing leaves it out. Never rejects. */
  started?(): Promise<void>;
  /** PO-8, CH-8: the session services the CLI's configuration declares, with the helpers the adapter's table names for each. */
  services?(): Promise<readonly SessionService[]>;
  close(): Promise<void>;
}
/** A server the CLI starts itself and keeps between turns (PO-8): its command and arguments as declared, variables filled in. */
export interface SessionService {
  name: string;
  command: string;
  args: readonly string[];
  /** Fragments of the command lines of processes the server starts for itself, such as a compiler server (the adapter's table). */
  helpers: readonly string[];
}
const unquoted = (line: string): string => line.replace(/"/g, "").replace(/\\/g, "/").trim();
const programName = (path: string): string => (path.split("/").at(-1) ?? "").replace(/\.exe$/i, "").toLowerCase();
/**
 * PO-8: whether a process's command line is the declared server's: the same program, ending with its declared arguments.
 * `helper` matches one of the server's named helpers instead. Quotes and path separators are ignored, and on Windows,
 * whose paths ignore case, so is case (review 296 C4).
 */
export function servesAs(service: SessionService, commandLine: string | undefined, helper = false, platform: NodeJS.Platform = process.platform): boolean {
  if (!commandLine) return false;
  const plain = (text: string): string => platform === "win32" ? unquoted(text).toLowerCase() : unquoted(text);
  const line = plain(commandLine);
  if (helper) return service.helpers.some((fragment) => fragment && line.includes(plain(fragment)));
  const args = plain(service.args.join(" "));
  if (args && !line.endsWith(args)) return false;
  const program = line.slice(0, args ? line.length - args.length : line.length).trim();
  return programName(program) === programName(plain(service.command));
}
/** Review 296 C1: an incomplete listing's reason where the platform's containment driver cannot list its tree at all. */
export const CANNOT_LIST = "this platform's containment driver cannot list its tree";
export type ChannelFactory = (options: ChannelOptions) => NativeChannel;
