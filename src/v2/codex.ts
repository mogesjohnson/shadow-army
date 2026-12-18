import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { CANNOT_LIST } from "./channel.js";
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
const itemKey = (threadId: string | undefined, turnId: string | undefined, itemId: string | undefined): string => JSON.stringify([threadId, turnId, itemId]);

interface PendingTurn {
  resolve: (result: TurnResult) => void;
  /** codex's turn id, from the `turn/start` answer or `turn/started`, whichever comes first. */
  id?: string;
  idKnown: Promise<string | undefined>;
  setId: (id: string | undefined) => void;
  /** Each agent message's text by item id, in order: streamed deltas until the item completes. */
  messages: Map<string, string>;
  /** Items codex marks as the final answer (`phase: "final_answer"`), as opposed to commentary. */
  finals: Set<string>;
  streamed: Set<string>;
  stopped: boolean;
  error?: NativeError;
  baseline?: Tokens;
  total?: Tokens;
  lasts: Tokens[];
  /** Usage updates naming a turn, held until this turn's id is known (CH-3). */
  held: Frame[];
  contextTokens?: number;
  contextWindow?: number;
}

/** CH-3: one long-lived `codex app-server` over stdio, one thread, one `turn/start` per message. */
export class CodexChannel implements NativeChannel {
  private readonly process: Promise<ManagedProcess>;
  private readonly ready: Promise<void>;
  private readonly requests = new Map<string, { resolve: (result: Frame) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  /** CH-6: open owner requests, by the id the event names, to codex's own JSON-RPC id. */
  private readonly approvals = new Map<string, unknown>();
  /** CH-6: open file-change items, by thread, turn and item id. */
  private readonly fileChanges = new Map<string, Frame>();
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private nextId = 1;
  private current?: PendingTurn;
  private threadId?: string;
  /** The thread's last running total: the next turn's baseline. Unknown after a resume until codex reports one. */
  private lastTotal?: Tokens;
  private closePromise?: Promise<void>;
  private closed = false;
  private acceptFrames = true;
  private drainTerminal = false;
  private closingResult?: TurnResult;
  private badLines = 0;
  private reason: NativeError = { kind: "transport", message: "codex channel closed" };
  private stopTimer?: NodeJS.Timeout;
  private stdout?: Readable;
  private stderr?: Readable;
  private paused = false;
  private managed?: ManagedProcess;
  private model?: string;
  private stderrDone: Promise<void> = Promise.resolve();
  private refusedStart = false;
  private containmentFailed = false;
  private resumeFailed = false;

  constructor(private readonly options: CodexChannelOptions) {
    this.process = this.spawn();
    this.ready = this.open();
    void this.ready.catch((error: unknown) => {
      const flags = error as { refusedStart?: boolean; containmentFailed?: boolean } | undefined;
      if (flags?.refusedStart) this.refusedStart = true;
      if (flags?.containmentFailed) this.containmentFailed = true;
      return this.failTransport(error instanceof Error ? error.message : String(error), false, flags?.refusedStart ? "other" : "transport");
    });
  }

  private async spawn(): Promise<ManagedProcess> {
    const command = this.options.command;
    if (command && !isAbsolute(command.file)) throw Object.assign(new Error(`codex command ${command.file} is not an absolute path`), { refusedStart: true });
    let launch;
    try { launch = await resolveLaunch(command?.file ?? "codex", this.options.cwd, this.options.env ?? process.env); }
    catch (error) {
      const message = !command && (error as NodeJS.ErrnoException).code === "ENOENT" ? "codex was not found on PATH outside the soldier's folder; install codex" : `codex cannot be started: ${error instanceof Error ? error.message : String(error)}`;
      throw Object.assign(new Error(message), { refusedStart: true });
    }
    if (launch.dropped.length) this.emit("raw", { type: "path", dropped: launch.dropped });
    let child: ManagedProcess;
    try { child = await spawnManagedProcess({ file: launch.file, identity: launch.real, args: [...(command?.args ?? []), "app-server"], cwd: this.options.cwd, env: launch.env }); }
    catch (error) {
      const flags = error as { launchRefused?: boolean; containmentFailed?: boolean } | undefined;
      if (flags?.launchRefused) throw Object.assign(error as Error, { refusedStart: true });
      if (flags?.containmentFailed) throw Object.assign(new Error(`codex process containment failed to start: ${(error as Error).message}`), { containmentFailed: true });
      throw error;
    }
    if (child.droppedPath.length) this.emit("raw", { type: "path", dropped: child.droppedPath });
    return child;
  }

  private emit(type: ChannelEvent["type"], data: unknown): void {
    this.options.onEvent({ type, data });
  }

  private async ended(message: string): Promise<void> {
    if (this.closed) return;
    this.paused = false;
    this.stdout?.resume(); this.stderr?.resume();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.stderrDone, new Promise((resolve) => { timer = setTimeout(resolve, STDERR_DRAIN_MS); })]);
    clearTimeout(timer);
    await this.failTransport(message, true);
  }

  private async open(): Promise<void> {
    const child = await this.process;
    this.managed = child;
    if (this.closed) return;
    this.stderrDone = new Promise((resolve) => { child.stderr.once("end", () => resolve()); child.stderr.once("close", () => resolve()); });
    child.stdout.on("data", (chunk: Buffer) => this.read(this.decoder.write(chunk)));
    child.stdout.on("end", () => {
      this.read(this.decoder.end());
      if (this.buffer.trim()) this.parseLine(this.buffer);
      this.buffer = "";
      void this.ended("codex output stream ended");
    });
    child.stdout.on("error", (error: Error) => { void this.failTransport(error.message); });
    child.stdin.on("error", (error: Error) => { void this.failTransport(error.message); });
    child.stderr.on("data", (chunk: Buffer) => this.emit("raw", { type: "stderr", text: chunk.toString("utf8") }));
    this.stderr = child.stderr;
    if (this.paused) child.stderr.pause();
    void child.exited.then((exit) => this.ended(`codex process ended (${exit.code ?? exit.signal ?? "unknown"})`)).catch((error: unknown) => this.failTransport(error instanceof Error ? error.message : String(error)));
    const init = await this.request("initialize", { clientInfo: { name: "shadow_army", title: "Shadow Army", version: "2" } });
    await this.write({ method: "initialized" });
    const params = codexThreadParams(this.options);
    const resume = this.options.resumeThreadId;
    let answer: Frame;
    // CH-9: the previous thread by id, with the same instructions and the mode of the soldier's autonomy (CH-7).
    try { answer = await this.request(resume ? "thread/resume" : "thread/start", resume ? { threadId: resume, ...params, excludeTurns: true } : params); }
    // Review 321 C1: only codex's own error answer is a refused resume; a death or a lost transport mid-request stays a counted crash.
    catch (error) { if (resume && (error as { rpcError?: unknown }).rpcError) this.resumeFailed = true; throw error; }
    const thread = object(answer.thread);
    this.threadId = string(thread?.id);
    if (!this.threadId) throw new Error(`codex answered ${resume ? "thread/resume" : "thread/start"} with no thread id`);
    this.lastTotal = resume ? undefined : { ...ZERO };
    if (resume) this.emit("raw", { type: "resumed", threadId: this.threadId });
    // CH-8: the running server's version. A resumed thread's `cliVersion` is the one that wrote it, perhaps an older codex.
    this.noteVersion(string(init.userAgent) ?? (resume ? undefined : string(thread?.cliVersion)));
    this.noteModel(string(answer.model));
    this.checkMode(answer);
    // Pausing (PO-7) only once the thread is open: earlier, it would starve the handshake's own answers.
    this.stdout = child.stdout;
    if (this.paused && !this.closed) child.stdout.pause();
  }

  /** CH-8: a codex newer than the fixtures connects, and says so once per version. */
  private noteVersion(text: string | undefined): void {
    const found = versionParts(text);
    if (!found) return;
    const version = found.join(".");
    this.emit("raw", { type: "version", cli: "codex", version });
    if (!isNewer(found, versionParts(CODEX_FIXTURE_VERSION)!) || noticedVersions.has(version)) return;
    noticedVersions.add(version);
    this.emit("raw", { type: "version_newer", cli: "codex", version, fixtures: CODEX_FIXTURE_VERSION, message: `codex ${version} is newer than its adapter's fixtures (${CODEX_FIXTURE_VERSION})` });
  }

  private noteModel(model: string | undefined): void {
    if (!model) return;
    if (this.model !== undefined && model !== this.model) this.emit("raw", { type: "model_changed", from: this.model, to: model });
    this.model = model;
  }

  /** CH-7: where the mode codex reports differs from the one passed, say both. */
  private checkMode(answer: Frame): void {
    const expected = codexThreadAccess(this.options.autonomy);
    const reported = { sandbox: string(object(answer.sandbox)?.type), approvalPolicy: answer.approvalPolicy, approvalsReviewer: string(answer.approvalsReviewer) };
    const differs = reported.sandbox !== undefined && reported.sandbox !== SANDBOX_TYPE[expected.sandbox]
      || reported.approvalPolicy !== undefined && reported.approvalPolicy !== expected.approvalPolicy
      || reported.approvalsReviewer !== undefined && reported.approvalsReviewer !== expected.approvalsReviewer;
    if (differs) this.emit("error", { kind: "other", message: `codex runs with ${JSON.stringify(reported)}, but Shadow Army passed ${JSON.stringify(expected)} for autonomy ${this.options.autonomy ?? "supervised"}` } satisfies NativeError);
  }

  pause(): void {
    this.paused = true;
    if (!this.closed) { this.stdout?.pause(); this.stderr?.pause(); }
  }

  resume(): void {
    this.paused = false;
    if (!this.closed) { this.stdout?.resume(); this.stderr?.resume(); }
  }

  get guardian(): Identity | undefined {
    return this.managed?.guardian;
  }

  /** PO-8 (review 282 C6): settles once codex's handshake is over, whether or not it succeeded. */
  started(): Promise<void> {
    return this.ready.catch(() => undefined);
  }

  async list(): Promise<TreeListing> {
    const managed = await this.process.catch(() => undefined);
    if (!managed) return { status: "incomplete", reason: "the codex process did not start", lastVerified: [] };
    if (!managed.list) return { status: "incomplete", reason: CANNOT_LIST, lastVerified: [] };
    const listing = await managed.list();
    return Array.isArray(listing) ? { status: "listed", processes: listing.map(({ pid, startTime }) => ({ pid, startTime })) } : listing;
  }

  private read(chunk: string): void {
    if (!this.acceptFrames) return;
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0 && this.acceptFrames) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) { void this.failTransport("codex JSON frame exceeded 16 MiB"); return; }
      if (line.trim()) this.parseLine(line);
    }
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME_BYTES) void this.failTransport("codex JSON frame exceeded 16 MiB");
  }

  private parseLine(line: string): void {
    let frame: Frame | undefined;
    try { frame = object(JSON.parse(line)); } catch { /* reported below */ }
    if (!frame || typeof frame.method !== "string" && frame.id === undefined) {
      // CH-8: never silently dropped. The whole line is redacted before it is cut, so no secret is cut in half.
      this.badLines++;
      const redacted = String(redact(line));
      this.emit("raw", { type: "unparseable_line", text: redacted });
      this.emit("error", { kind: "other", message: `codex emitted an unparseable line: ${redacted.length > BAD_LINE_EXCERPT ? `${redacted.slice(0, BAD_LINE_EXCERPT)}...` : redacted}` } satisfies NativeError);
      if (this.badLines >= MAX_BAD_LINES_IN_A_ROW) void this.failTransport(`codex connection lost: ${MAX_BAD_LINES_IN_A_ROW} unparseable lines in a row`);
      return;
    }
    this.badLines = 0;
    this.emit("raw", frame);
    const method = string(frame.method);
    if (method === undefined) { this.answered(frame); return; }
    if (frame.id !== undefined && frame.id !== null) { this.serverRequest(method, frame); return; }
    this.notification(method, object(frame.params) ?? {});
  }

  /** The answer to one of this channel's requests. */
  private answered(frame: Frame): void {
    const key = String(frame.id);
    const pending = this.requests.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.requests.delete(key);
    const error = object(frame.error);
    if (error) pending.reject(Object.assign(new Error(string(error.message) ?? "codex request failed"), { rpcError: error }));
    else pending.resolve(object(frame.result) ?? {});
  }

  /** CH-6: codex asks the owner. No adapter answers by itself; a request with no running turn waits for codex to clear it. */
  private serverRequest(method: string, frame: Frame): void {
    const turn = this.current;
    const params = object(frame.params);
    const turnId = string(params?.turnId), threadId = string(params?.threadId);
    if (OWNER_REQUESTS.has(method)) {
      // A subagent's thread asks during the running turn too; on this thread, only the running turn's requests are relayed.
      const ours = threadId !== undefined && threadId !== this.threadId || turnId === undefined || turn?.id === undefined || turnId === turn.id;
      if (turn && !turn.stopped && ours) {
        const requestId = String(frame.id);
        this.approvals.set(requestId, frame.id);
        // CH-6: codex sends a file change's diff in its `item/started`, not in the request; the owner sees it unmodified.
        const proposed = method === "item/fileChange/requestApproval" ? this.fileChanges.get(itemKey(threadId, turnId, string(params?.itemId))) : undefined;
        this.emit("approval", { ...frame, request_id: requestId, ...(proposed ? { changes: proposed.changes } : {}) });
      } else this.emit("raw", { type: "request_ignored", request_id: String(frame.id), method, reason: turn && !turn.stopped ? "another turn's request" : "no running turn" });
      return;
    }
    // Shadow Army registers no dynamic tools and manages no tokens: codex is told so rather than left waiting.
    void this.write({ id: frame.id, error: { code: -32601, message: `Shadow Army does not handle ${method}` } }).catch(() => undefined);
  }

  /** A notification for the running turn names its thread and, where it has one, its turn. */
  private ownTurn(params: Frame): PendingTurn | undefined {
    const turn = this.current;
    if (!turn || string(params.threadId) !== this.threadId) return undefined;
    const turnId = string(params.turnId) ?? string(object(params.turn)?.id);
    return turnId === undefined || turn.id === undefined || turnId === turn.id ? turn : undefined;
  }

  private notification(method: string, params: Frame): void {
    if (method === "serverRequest/resolved") {
      // CH-6: codex cleared its request; after a stop this comes just after `turn/completed` (spike S6).
      const requestId = String(params.requestId);
      if (this.approvals.delete(requestId)) this.emit("raw", { type: "approval_closed", request_id: requestId, reason: "resolved" });
      return;
    }
    if (method === "thread/tokenUsage/updated") { this.tokenUsage(params); return; }
    if (method === "model/rerouted") { this.noteModel(string(params.toModel) ?? string(params.model)); return; }
    this.noteFileChange(method, params);
    const turn = this.ownTurn(params);
    if (!turn) return;
    if (method === "turn/started") { const id = string(object(params.turn)?.id); if (id && turn.id === undefined) turn.setId(id); return; }
    if (method === "turn/completed") { this.completed(turn, object(params.turn) ?? {}); return; }
    if (method === "error") {
      const error = codexNativeError(params.error);
      // codex is retrying by itself: a notice, and the turn goes on.
      if (params.willRetry === true) { this.emit("retry", { error: params.error } satisfies RetryNotice); return; }
      if (!turn.error || turn.error.kind === "other") turn.error = error;
      this.emit("error", error);
      return;
    }
    if (method === "item/agentMessage/delta") {
      const itemId = string(params.itemId) ?? "", delta = string(params.delta) ?? "";
      turn.messages.set(itemId, (turn.messages.get(itemId) ?? "") + delta);
      turn.streamed.add(itemId);
      this.emit("text", delta);
      return;
    }
    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") { this.emit("thinking", string(params.delta) ?? ""); return; }
    const item = object(params.item);
    const type = string(item?.type);
    if (!item || !type) return;
    if (method === "item/completed" && type === "agentMessage") {
      const itemId = string(item.id) ?? "", text = string(item.text) ?? "";
      if (!turn.streamed.has(itemId) && text) this.emit("text", text);
      turn.messages.set(itemId, text);
      if (item.phase === "final_answer") turn.finals.add(itemId);
    } else if (!MESSAGE_ITEMS.has(type)) {
      if (method === "item/started") this.emit("tool_call", item);
      else if (method === "item/completed") this.emit("tool_result", item);
    }
  }

  /** CH-6: a file change's item, any thread's, while it is open: its approval request names it by thread, turn and item id. */
  private noteFileChange(method: string, params: Frame): void {
    const item = object(params.item);
    if (string(item?.type) !== "fileChange") return;
    const key = itemKey(string(params.threadId), string(params.turnId), string(item!.id));
    if (method === "item/started") this.fileChanges.set(key, item!);
    else if (method === "item/completed") this.fileChanges.delete(key);
  }

  /** CH-3, section 5.1: usage and the context window. A late update for an earlier turn moves the running turn's baseline only. */
  private tokenUsage(params: Frame): void {
    const usage = object(params.tokenUsage);
    if (string(params.threadId) !== this.threadId) { this.emit("usage", { scope: "auxiliary", raw: usage }); return; }
    const total = tokens(usage?.total), last = tokens(usage?.last);
    // A resumed thread's saved usage is replayed under its own turn id (codex 0.172.0): until the running turn's id is
    // known, an update naming a turn waits, so a replay becomes the baseline rather than this turn's tokens.
    if (this.current && this.current.id === undefined && string(params.turnId) !== undefined) { this.current.held.push(params); return; }
    const turn = this.ownTurn(params);
    if (turn) {
      // A stopped turn can get the thread total re-sent unchanged (codex 0.172.0, live): it reports no new request, so its `last` is not this turn's.
      const repeated = total !== undefined && this.lastTotal !== undefined && TOKEN_FIELDS.every((key) => total[key] === this.lastTotal![key]);
      if (last && !repeated) turn.lasts.push(last);
      if (total) turn.total = total;
      // A repeated total names no new request, so it leaves the meter where it was.
      if (last && !repeated) turn.contextTokens = last.totalTokens ?? last.inputTokens! + last.outputTokens!;
      turn.contextWindow = number(usage?.modelContextWindow) ?? turn.contextWindow;
      this.emit("usage", { scope: "main", contextTokens: turn.contextTokens, ...(turn.contextWindow === undefined ? {} : { contextWindow: turn.contextWindow }), raw: usage });
    } else if (this.current && !this.current.lasts.length && total) this.current.baseline = total;
    if (total) this.lastTotal = total;
  }

  private turnUsage(turn: PendingTurn): TurnUsage | undefined {
    const counted = codexTurnShare(turn.baseline, turn.total, turn.lasts);
    // Nothing counted is "not reported", never a turn that cost nothing: codex reports no figures for a request a stop cut short.
    if (!counted || TOKEN_FIELDS.every((key) => !counted.share[key])) return undefined;
    const { share, source } = counted;
    return {
      // TurnUsage keeps claude's meaning: `inputTokens` is uncached input, beside `cachedInputTokens`. codex's input holds its cached input.
      inputTokens: share.inputTokens === undefined ? undefined : share.inputTokens - (share.cachedInputTokens ?? 0), cachedInputTokens: share.cachedInputTokens, outputTokens: share.outputTokens,
      raw: { source, share, ...(turn.baseline ? { baseline: turn.baseline } : {}), ...(turn.total ? { total: turn.total } : {}), lasts: turn.lasts, ...(this.model ? { model: this.model } : {}) },
    };
  }

  /** CH-3, CH-10: `turn/completed` ends the turn, a stopped one too; its status says how. */
  private completed(turn: PendingTurn, native: Frame): void {
    const status = string(native.status);
    const ended = native.error ? codexNativeError(native.error) : undefined;
    // A typed error seen during the turn outranks a generic one at its end.
    const error = ended && ended.kind !== "other" ? ended : turn.error ?? ended;
    const usage = this.turnUsage(turn);
    if (usage) this.emit("usage", { scope: "turn", ...usage, ...(turn.contextWindow === undefined ? {} : { contextWindow: turn.contextWindow }) });
    // The reply is codex's final answer where it marks one; otherwise every message, commentary included.
    const text = [...turn.messages].filter(([id, value]) => value && (!turn.finals.size || turn.finals.has(id))).map(([, value]) => value).join("\n\n");
    const result: TurnResult = status === "completed"
      ? { status: "completed", text, refusal: false, sessionId: this.threadId, contextTokens: turn.contextTokens, usage }
      : status === "interrupted"
        ? { status: "interrupted", text, refusal: false, sessionId: this.threadId, contextTokens: turn.contextTokens, usage, ...(error ? { error } : {}) }
        : { status: "failed", text, refusal: false, sessionId: this.threadId, contextTokens: turn.contextTokens, usage, error: error ?? { kind: "other", message: `codex ended the turn with status ${status ?? "(none)"}` } };
    if (this.closed) { if (this.drainTerminal) this.closingResult = result; }
    else this.finish(result);
  }

  /** CH-6: a request still open when its turn ends or is stopped is closed then, and no answer is sent for it afterwards. */
  private closeApprovals(reason: string): void {
    for (const requestId of this.approvals.keys()) this.emit("raw", { type: "approval_closed", request_id: requestId, reason });
    this.approvals.clear();
  }

  private finish(result: TurnResult): void {
    const turn = this.current;
    if (!turn) return;
    this.current = undefined;
    clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    turn.setId(turn.id);
    this.closeApprovals("turn ended");
    this.fileChanges.clear();
    this.emit("turn_end", result);
    turn.resolve(result);
  }

  send(text: string): Promise<TurnResult> {
    if (this.current) return Promise.reject(new Error("codex already has a running turn"));
    if (this.closed) return Promise.resolve({ status: "interrupted", text: "", refusal: false, sessionId: this.threadId, error: this.reason });
    return new Promise((resolve) => {
      let setId!: (id: string | undefined) => void;
      const idKnown = new Promise<string | undefined>((done) => { setId = done; });
      const turn: PendingTurn = { resolve, idKnown, setId: (id) => {
        if (id !== undefined) turn.id ??= id;
        setId(id);
        if (turn.id !== undefined && this.current === turn) for (const params of turn.held.splice(0)) this.tokenUsage(params);
      }, messages: new Map(), finals: new Set(), streamed: new Set(), stopped: false, lasts: [], held: [] };
      this.current = turn;
      void this.ready.then(async () => {
        if (this.current !== turn || this.closed) return;
        turn.baseline = this.lastTotal;
        const answer = await this.request("turn/start", { threadId: this.threadId, input: [{ type: "text", text, text_elements: [] }] });
        const id = string(object(answer.turn)?.id);
        if (id) turn.setId(id);
      }).catch((error: unknown) => {
        if (this.current !== turn || this.closed) return;
        const message = error instanceof Error ? error.message : String(error);
        // codex refused this turn and the session is still open; anything else is a lost connection.
        if ((error as { rpcError?: unknown }).rpcError) this.finish({ status: "failed", text: "", refusal: false, sessionId: this.threadId, error: { kind: "other", message } });
        else void this.failTransport(message);
      });
    });
  }

  private async write(frame: Frame): Promise<void> {
    if (this.closed) throw new Error(this.reason.message);
    const child = await this.process;
    await new Promise<void>((resolve, reject) => child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => error ? reject(error) : resolve()));
  }

  private request(method: string, params: Frame): Promise<Frame> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.requests.delete(String(id)); reject(new Error(`codex ${method} request timed out`)); }, this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      timer.unref();
      this.requests.set(String(id), { resolve, reject, timer });
      void this.write({ id, method, params }).catch((error: unknown) => {
        clearTimeout(timer); this.requests.delete(String(id)); reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /**
   * CH-10: codex's own `turn/interrupt`; the session stays open. The turn has stopped only at its `turn/completed`, and what
   * comes before that is still the stopped turn's. Its open requests close now, approving nothing (CH-6); codex clears them
   * with `serverRequest/resolved`. A turn not ended 30 s after the stop, on the monotonic clock, takes the process tree's end,
   * and the closed event names the thread to resume (CH-9).
   */
  async interrupt(): Promise<void> {
    await this.ready.catch(() => undefined);
    const turn = this.current;
    if (this.closed || !turn || turn.stopped) return;
    turn.stopped = true;
    this.closeApprovals("stopped");
    this.stopTimer = setTimeout(() => { if (this.current === turn) void this.failTransport("codex did not end the turn within 30 seconds of stop"); }, this.options.interruptTimeoutMs ?? 30_000);
    this.stopTimer.unref();
    const turnId = turn.id ?? await turn.idKnown;
    if (this.current !== turn || this.closed || turnId === undefined) return;
    // A refused interrupt (the turn had just finished) is recorded; the turn's end event, or the fallback, still ends it.
    await this.request("turn/interrupt", { threadId: this.threadId, turnId }).catch((error: unknown) => {
      if (!this.closed) this.emit("raw", { type: "interrupt_refused", message: error instanceof Error ? error.message : String(error) });
    });
  }

  /** CH-6: the owner's answer goes back unchanged, as the JSON-RPC result of codex's request. */
  async respondApproval(requestId: string, response: unknown): Promise<void> {
    const id = this.approvals.get(requestId);
    if (!this.current || this.current.stopped || id === undefined || this.closed) throw new Error("codex approval request is no longer open");
    const answer = object(response);
    if (!answer) throw new Error("codex approval response must be its native result object, such as {\"decision\":\"decline\"}");
    this.approvals.delete(requestId);
    await this.write({ id, result: answer });
  }

  private async failTransport(message: string, drainTerminal = false, kind: NativeError["kind"] = "transport"): Promise<void> {
    if (this.closed) return;
    this.reason = { kind, message };
    this.drainTerminal = drainTerminal;
    this.emit("error", this.reason);
    await this.shutdown(false);
  }

  /** The owner's close: codex gets stdin EOF and its exit grace (PO-7, PO-10). */
  close(): Promise<void> {
    return this.shutdown(true);
  }

  private shutdown(grace: boolean): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.paused = false;
    this.stdout?.resume(); this.stderr?.resume();
    clearTimeout(this.stopTimer);
    this.closeApprovals("closed");
    for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(new Error(this.reason.message)); }
    this.requests.clear();
    this.closePromise = (async () => {
      const child = await this.process.catch(() => undefined);
      let containmentStopped = !this.containmentFailed;
      try {
        if (child) { child.stdin.end(); await child.close({ grace }); }
      } catch (error) {
        containmentStopped = false;
        this.reason = { kind: "transport", message: `codex process containment failed: ${error instanceof Error ? error.message : String(error)}` };
        this.emit("error", this.reason);
      }
      this.acceptFrames = false;
      const turn = this.current;
      const typed = containmentStopped && turn?.error && turn.error.kind !== "other" && turn.error.kind !== "transport" ? turn.error : undefined;
      this.finish(containmentStopped && this.closingResult ? this.closingResult : { status: "interrupted", text: turn ? [...turn.messages.values()].filter(Boolean).join("\n\n") : "", refusal: false, sessionId: this.threadId, contextTokens: turn?.contextTokens, usage: turn && this.turnUsage(turn), error: typed ?? this.reason });
      // CH-9: the thread id is what a restart resumes by.
      this.emit("closed", { sessionId: this.threadId, reason: this.reason, containmentStopped, refusedStart: this.refusedStart, resumeFailed: this.resumeFailed });
    })();
    return this.closePromise;
  }
}
