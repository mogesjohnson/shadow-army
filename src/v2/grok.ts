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

/**
 * CH-4: `grok <flags> agent --no-leader stdio`, on every start and resume, so `~/.grok/config.toml`'s `permission_mode` never applies.
 * `--permission-mode` is a top-level option that `grok agent` rejects (exit 2), so the flags go before `agent`. `--no-leader`
 * starts the soldier's own agent even when the owner's config turns leader mode on, which would run it in a shared process
 * outside its containment (PO-9, PO-11); it disables no vendor safeguard.
 */
export function grokArgs(options: Pick<ChannelOptions, "autonomy" | "command">): string[] {
  return [...(options.command?.args ?? []), ...grokAgentFlags(options.autonomy), "agent", "--no-leader", "stdio"];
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
export class GrokChannel implements NativeChannel {
  private readonly process: Promise<ManagedProcess>;
  private readonly ready: Promise<void>;
  private readonly requests = new Map<string, { resolve: (result: Frame) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
  /** CH-6: open `session/request_permission` requests, by the id the event names, to grok's own JSON-RPC id. */
  private readonly approvals = new Map<string, unknown>();
  private readonly decoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  /** The end of grok's standard error, redacted, for the message of a lost process. */
  private stderrTail = "";
  private buffer = "";
  private nextId = 1;
  private current?: PendingTurn;
  private sessionId?: string;
  private closePromise?: Promise<void>;
  private closed = false;
  private acceptFrames = true;
  private badLines = 0;
  private reason: NativeError = { kind: "transport", message: "grok channel closed" };
  private stopTimer?: NodeJS.Timeout;
  private stdout?: Readable;
  private stderr?: Readable;
  private paused = false;
  private managed?: ManagedProcess;
  private model?: string;
  private stderrDone: Promise<void> = Promise.resolve();
  private stdoutDone: Promise<void> = Promise.resolve();
  private refusedStart = false;
  private containmentFailed = false;
  private resumeFailed = false;

  constructor(private readonly options: GrokChannelOptions) {
    this.process = this.spawn();
    this.ready = this.open();
    void this.ready.catch((error: unknown) => {
      const flags = error as { refusedStart?: boolean; containmentFailed?: boolean; rpcError?: unknown } | undefined;
      if (flags?.refusedStart) this.refusedStart = true;
      if (flags?.containmentFailed) this.containmentFailed = true;
      const kind = flags?.rpcError ? grokNativeError(flags.rpcError).kind : flags?.refusedStart ? "other" : "transport";
      return this.failTransport(error instanceof Error ? error.message : String(error), kind);
    });
  }

  private async spawn(): Promise<ManagedProcess> {
    const command = this.options.command;
    if (command && !isAbsolute(command.file)) throw Object.assign(new Error(`grok command ${command.file} is not an absolute path`), { refusedStart: true });
    let launch;
    try { launch = await resolveLaunch(command?.file ?? "grok", this.options.cwd, this.options.env ?? process.env); }
    catch (error) {
      const message = !command && (error as NodeJS.ErrnoException).code === "ENOENT" ? "grok was not found on PATH outside the soldier's folder; install grok" : `grok cannot be started: ${error instanceof Error ? error.message : String(error)}`;
      throw Object.assign(new Error(message), { refusedStart: true });
    }
    if (launch.dropped.length) this.emit("raw", { type: "path", dropped: launch.dropped });
    let child: ManagedProcess;
    try { child = await spawnManagedProcess({ file: launch.file, identity: launch.real, args: grokArgs(this.options), cwd: this.options.cwd, env: launch.env }); }
    catch (error) {
      const flags = error as { launchRefused?: boolean; containmentFailed?: boolean } | undefined;
      if (flags?.launchRefused) throw Object.assign(error as Error, { refusedStart: true });
      if (flags?.containmentFailed) throw Object.assign(new Error(`grok process containment failed to start: ${(error as Error).message}`), { containmentFailed: true });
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
    // Both streams are read to their end first, so a prompt's answer written just before the exit still ends its turn (PO-8).
    await Promise.race([Promise.all([this.stderrDone, this.stdoutDone]), new Promise((resolve) => { timer = setTimeout(resolve, STDERR_DRAIN_MS); })]);
    clearTimeout(timer);
    const tail = this.stderrTail.trim();
    const kind = tail ? grokNativeError({ message: tail }).kind : "other";
    await this.failTransport(tail ? `${message}: ${tail}` : message, kind === "other" ? "transport" : kind);
  }

  private async open(): Promise<void> {
    const child = await this.process;
    this.managed = child;
    if (this.closed) return;
    this.stderrDone = new Promise((resolve) => { child.stderr.once("end", () => resolve()); child.stderr.once("close", () => resolve()); });
    this.stdoutDone = new Promise((resolve) => { child.stdout.once("end", () => resolve()); child.stdout.once("close", () => resolve()); });
    child.stdout.on("data", (chunk: Buffer) => this.read(this.decoder.write(chunk)));
    child.stdout.on("end", () => {
      this.read(this.decoder.end());
      if (this.buffer.trim()) this.parseLine(this.buffer);
      this.buffer = "";
      void this.ended("grok output stream ended");
    });
    child.stdout.on("error", (error: Error) => { void this.failTransport(error.message); });
    child.stdin.on("error", (error: Error) => { void this.failTransport(error.message); });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      this.stderrTail = String(redact(this.stderrTail + text)).slice(-500);
      this.emit("raw", { type: "stderr", text });
    });
    this.stderr = child.stderr;
    if (this.paused) child.stderr.pause();
    void child.exited.then((exit) => this.ended(`grok process ended (${exit.code ?? exit.signal ?? "unknown"})`)).catch((error: unknown) => this.failTransport(error instanceof Error ? error.message : String(error)));
    // No file system or terminal is offered: grok uses its own tools, under its own permission mode (CH-7).
    const init = await this.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "shadow_army", title: "Shadow Army", version: "2" } });
    this.noteVersion(string(object(init._meta)?.agentVersion) ?? string(object(init.agentInfo)?.version));
    const resume = this.options.resumeSessionId;
    // CH-4: the instructions go in `_meta.rules`, beside grok's own prompt, never in its place (CH-7).
    const params = { cwd: this.options.cwd, mcpServers: [], _meta: { rules: this.options.instructions } };
    let answer: Frame;
    try {
      if (resume && object(init.agentCapabilities)?.loadSession !== true) throw new Error("grok does not offer session/load, so the session cannot be resumed");
      // CH-9: `session/load` replays the history as updates; with no running turn they are recorded, not shown as a reply.
      answer = await this.request(resume ? "session/load" : "session/new", resume ? { sessionId: resume, ...params } : params);
    } catch (error) { if (resume) this.resumeFailed = true; throw error; }
    this.sessionId = resume ?? string(answer.sessionId);
    if (!this.sessionId) throw new Error("grok answered session/new with no session id");
    if (resume) this.emit("raw", { type: "resumed", sessionId: this.sessionId });
    await this.chooseModel(answer);
    // Pausing (PO-7) only once the session is open: earlier, it would starve the handshake's own answers.
    this.stdout = child.stdout;
    if (this.paused && !this.closed) child.stdout.pause();
  }

  /** The soldier's model, through the session's own `model` config option where grok lists one; a refusal is said, not fatal. */
  private async chooseModel(answer: Frame): Promise<void> {
    const options = Array.isArray(answer.configOptions) ? answer.configOptions.map(object) : [];
    const option = options.find((entry) => entry?.id === "model");
    const current = string(option?.currentValue) ?? string(object(answer.models)?.currentModelId);
    this.model = current;
    if (!this.options.model || current === this.options.model) return;
    if (!option) { this.emit("raw", { type: "model_unavailable", requested: this.options.model, running: current ?? null, reason: "grok lists no model option for the session" }); return; }
    try {
      await this.request("session/set_config_option", { sessionId: this.sessionId, configId: "model", value: this.options.model });
      this.emit("raw", { type: "model_changed", from: current, to: this.options.model });
      this.model = this.options.model;
    } catch (error) {
      this.emit("error", { kind: "other", message: `grok runs model ${current ?? "(unknown)"}, and refused ${this.options.model}: ${error instanceof Error ? error.message : String(error)}` } satisfies NativeError);
    }
  }

  /** CH-8: a grok newer than the fixtures connects, and says so once per version. */
  private noteVersion(text: string | undefined): void {
    const found = versionParts(text);
    if (!found) return;
    const version = found.join(".");
    this.emit("raw", { type: "version", cli: "grok", version });
    if (!isNewer(found, versionParts(GROK_FIXTURE_VERSION)!) || noticedVersions.has(version)) return;
    noticedVersions.add(version);
    this.emit("raw", { type: "version_newer", cli: "grok", version, fixtures: GROK_FIXTURE_VERSION, message: `grok ${version} is newer than its adapter's fixtures (${GROK_FIXTURE_VERSION})` });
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

  /** PO-8 (review 282 C6): settles once grok's handshake is over, whether or not it succeeded. */
  started(): Promise<void> {
    return this.ready.catch(() => undefined);
  }

  async list(): Promise<TreeListing> {
    const managed = await this.process.catch(() => undefined);
    if (!managed) return { status: "incomplete", reason: "the grok process did not start", lastVerified: [] };
    if (!managed.list) return { status: "incomplete", reason: "this platform's containment driver cannot list its tree", lastVerified: [] };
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
      if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) { void this.failTransport("grok JSON frame exceeded 16 MiB"); return; }
      if (line.trim()) this.parseLine(line);
    }
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME_BYTES) void this.failTransport("grok JSON frame exceeded 16 MiB");
  }

  private parseLine(line: string): void {
    let frame: Frame | undefined;
    try { frame = object(JSON.parse(line)); } catch { /* reported below */ }
    if (!frame || typeof frame.method !== "string" && frame.id === undefined) {
      // CH-8: never silently dropped. The whole line is redacted before it is cut, so no secret is cut in half.
      this.badLines++;
      const redacted = String(redact(line));
      this.emit("raw", { type: "unparseable_line", text: redacted });
      this.emit("error", { kind: "other", message: `grok emitted an unparseable line: ${redacted.length > BAD_LINE_EXCERPT ? `${redacted.slice(0, BAD_LINE_EXCERPT)}...` : redacted}` } satisfies NativeError);
      if (this.badLines >= MAX_BAD_LINES_IN_A_ROW) void this.failTransport(`grok connection lost: ${MAX_BAD_LINES_IN_A_ROW} unparseable lines in a row`);
      return;
    }
    this.badLines = 0;
    this.emit("raw", frame);
    const method = string(frame.method);
    if (method === undefined) { this.answered(frame); return; }
    if (frame.id !== undefined && frame.id !== null) { this.agentRequest(method, frame); return; }
    if (method === "session/update") this.update(object(frame.params) ?? {});
  }

  /** The answer to one of this channel's requests. */
  private answered(frame: Frame): void {
    const key = String(frame.id);
    const pending = this.requests.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.requests.delete(key);
    const error = object(frame.error);
    if (error) pending.reject(Object.assign(new Error(string(error.message) ?? "grok request failed"), { rpcError: error }));
    else pending.resolve(object(frame.result) ?? {});
  }

  /** CH-6: grok asks the owner. No adapter answers by itself; a request with no running turn waits for grok to clear it. */
  private agentRequest(method: string, frame: Frame): void {
    if (method === "session/request_permission") {
      const turn = this.current;
      const ours = string(object(frame.params)?.sessionId) === undefined || string(object(frame.params)?.sessionId) === this.sessionId;
      const requestId = String(frame.id);
      if (turn?.prompted && ours && turn.stopped) {
        // CH-6: a request a stopped turn still sends is the stop's too: answered `cancelled` at once, never shown.
        void this.write({ jsonrpc: "2.0", id: frame.id, result: CANCELLED_OUTCOME }).catch(() => undefined);
        this.emit("raw", { type: "approval_closed", request_id: requestId, reason: "stopped" });
      } else if (turn?.prompted && ours) {
        this.approvals.set(requestId, frame.id);
        this.emit("approval", { ...frame, request_id: requestId });
      } else this.emit("raw", { type: "request_ignored", request_id: requestId, method, reason: turn?.prompted ? "another session's request" : "no running turn" });
      return;
    }
    // No file system or terminal was offered: grok is told so rather than left waiting.
    void this.write({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: `Shadow Army does not handle ${method}` } }).catch(() => undefined);
  }

  /** ACP `session/update`: what grok streams during a turn. Events before the prompt's answer belong to the turn, a stopped one too. */
  private update(params: Frame): void {
    const turn = this.current;
    const update = object(params.update);
    const kind = string(update?.sessionUpdate);
    if (!turn?.prompted || !update || string(params.sessionId) !== this.sessionId) return;
    if (kind === "agent_message_chunk") {
      const text = string(object(update.content)?.text) ?? "";
      turn.text += text;
      if (text) this.emit("text", text);
    } else if (kind === "agent_thought_chunk") this.emit("thinking", string(object(update.content)?.text) ?? "");
    else if (kind === "tool_call") this.emit("tool_call", update);
    else if (kind === "tool_call_update") this.emit("tool_result", update);
    else if (kind === "usage_update") {
      turn.contextTokens = number(update.used) ?? turn.contextTokens;
      this.emit("usage", { scope: "main", contextTokens: turn.contextTokens, ...(number(update.size) === undefined ? {} : { contextWindow: number(update.size) }), raw: update });
    }
  }

  /** CH-4, CH-10: the answer to `session/prompt` ends the turn, a stopped one too; its stop reason says how. */
  private completed(turn: PendingTurn, answer: Frame): void {
    const stopReason = string(answer.stopReason);
    const usage = grokTurnUsage(answer._meta, this.model);
    if (usage) this.emit("usage", { scope: "turn", ...usage });
    const base = { text: turn.text, sessionId: this.sessionId, contextTokens: turn.contextTokens, usage };
    const result: TurnResult = stopReason === "end_turn" || stopReason === "refusal"
      ? { status: "completed", refusal: stopReason === "refusal", ...base }
      // A cancelled turn the owner did not stop was cancelled by grok, as when the owner rejects a permission (probe P-15).
      : stopReason === "cancelled"
        ? { status: "interrupted", refusal: false, ...base }
        : { status: "failed", refusal: false, ...base, error: { kind: "other", message: `grok ended the turn with stop reason ${stopReason ?? "(none)"}` } };
    this.finish(result);
  }

  /** CH-6: a request still open when its turn ends is closed then, and no answer is sent for it afterwards. */
  private closeApprovals(reason: string): void {
    for (const requestId of this.approvals.keys()) this.emit("raw", { type: "approval_closed", request_id: requestId, reason });
    this.approvals.clear();
  }

  /** CH-6, M2-AC7: a stop or a shutdown answers each open request with ACP's `cancelled` outcome; nothing is approved. */
  private cancelApprovals(reason: string): void {
    for (const id of this.approvals.values()) void this.write({ jsonrpc: "2.0", id, result: CANCELLED_OUTCOME }, true).catch(() => undefined);
    this.closeApprovals(reason);
  }

  private finish(result: TurnResult): void {
    const turn = this.current;
    if (!turn) return;
    this.current = undefined;
    clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    this.closeApprovals("turn ended");
    this.emit("turn_end", result);
    turn.resolve(result);
  }

  send(text: string): Promise<TurnResult> {
    if (this.current) return Promise.reject(new Error("grok already has a running turn"));
    if (this.closed) return Promise.resolve({ status: "interrupted", text: "", refusal: false, sessionId: this.sessionId, error: this.reason });
    return new Promise((resolve) => {
      const turn: PendingTurn = { resolve, text: "", prompted: false, stopped: false };
      this.current = turn;
      void this.ready.then(async () => {
        if (this.current !== turn || this.closed) return;
        // Stopped before the prompt went out: grok never sees it.
        if (turn.stopped) { this.finish({ status: "interrupted", text: "", refusal: false, sessionId: this.sessionId }); return; }
        turn.prompted = true;
        const answer = await this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, false);
        if (this.current === turn && !this.closed) this.completed(turn, answer);
      }).catch((error: unknown) => {
        if (this.current !== turn || this.closed) return;
        const rpcError = (error as { rpcError?: unknown }).rpcError;
        // grok refused or failed this prompt and the session is still open; anything else is a lost connection.
        if (rpcError) this.finish({ status: turn.stopped ? "interrupted" : "failed", text: turn.text, refusal: false, sessionId: this.sessionId, contextTokens: turn.contextTokens, error: grokNativeError(rpcError) });
        else void this.failTransport(error instanceof Error ? error.message : String(error));
      });
    });
  }

  private async write(frame: Frame, evenClosing = false): Promise<void> {
    if (this.closed && !evenClosing) throw new Error(this.reason.message);
    const child = await this.process;
    if (!child.stdin.writable) throw new Error("grok input is closed");
    await new Promise<void>((resolve, reject) => child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => error ? reject(error) : resolve()));
  }

  /** A request and its answer; `timeoutMs: false` for a prompt, which lasts as long as its turn. */
  private request(method: string, params: Frame, timeoutMs: number | false = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS): Promise<Frame> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === false ? undefined : setTimeout(() => { this.requests.delete(String(id)); reject(new Error(`grok ${method} request timed out`)); }, timeoutMs);
      timer?.unref();
      this.requests.set(String(id), { resolve, reject, timer });
      void this.write({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
        clearTimeout(timer); this.requests.delete(String(id)); reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /**
   * CH-10: ACP's `session/cancel`; the session stays open. The turn has stopped only when grok answers the original
   * `session/prompt` (stop reason `cancelled`), and updates before that are still the stopped turn's. Its open permission
   * requests are answered `cancelled` now, approving nothing (CH-6). A turn not ended 30 s after the stop, on the monotonic
   * clock, takes the process tree's end, and the closed event names the session to load (CH-9).
   */
  async interrupt(): Promise<void> {
    const queued = this.current;
    // A message still waiting for the session to open is stopped before it is sent.
    if (queued && !queued.prompted && !queued.stopped) { queued.stopped = true; return; }
    await this.ready.catch(() => undefined);
    const turn = this.current;
    if (this.closed || !turn || turn.stopped) return;
    turn.stopped = true;
    this.stopTimer = setTimeout(() => { if (this.current === turn) void this.failTransport("grok did not end the turn within 30 seconds of stop"); }, this.options.interruptTimeoutMs ?? 30_000);
    this.stopTimer.unref();
    // ACP: the cancel first, then the `cancelled` answers.
    await this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } }).catch((error: unknown) => {
      if (!this.closed) this.emit("raw", { type: "interrupt_refused", message: error instanceof Error ? error.message : String(error) });
    });
    this.cancelApprovals("stopped");
  }

  /** CH-6: the owner's answer goes back unchanged, as the JSON-RPC result of grok's request. */
  async respondApproval(requestId: string, response: unknown): Promise<void> {
    const id = this.approvals.get(requestId);
    if (!this.current || this.current.stopped || id === undefined || this.closed) throw new Error("grok permission request is no longer open");
    const answer = object(response);
    if (!answer) throw new Error("grok permission response must be its native result object, such as {\"outcome\":{\"outcome\":\"selected\",\"optionId\":\"reject-once\"}}");
    this.approvals.delete(requestId);
    await this.write({ jsonrpc: "2.0", id, result: answer });
  }

  private async failTransport(message: string, kind: NativeError["kind"] = "transport"): Promise<void> {
    if (this.closed) return;
    this.reason = { kind, message };
    this.emit("error", this.reason);
    await this.shutdown(false);
  }

  /** The owner's close: grok gets stdin EOF and its exit grace (PO-7, PO-10). */
  close(): Promise<void> {
    return this.shutdown(true);
  }

  private shutdown(grace: boolean): Promise<void> {
    if (this.closePromise) return this.closePromise;
    // PO-7, M2-AC7: a shutdown closes open requests as a stop does; the session is closed, not resumed.
    if (this.current && this.approvals.size) {
      void this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } }, true).catch(() => undefined);
      this.cancelApprovals("closed");
    }
    this.closed = true;
    this.paused = false;
    this.stdout?.resume(); this.stderr?.resume();
    clearTimeout(this.stopTimer);
    for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(new Error(this.reason.message)); }
    this.requests.clear();
    this.closePromise = (async () => {
      const child = await this.process.catch(() => undefined);
      let containmentStopped = !this.containmentFailed;
      try {
        if (child) { child.stdin.end(); await child.close({ grace }); }
      } catch (error) {
        containmentStopped = false;
        this.reason = { kind: "transport", message: `grok process containment failed: ${error instanceof Error ? error.message : String(error)}` };
        this.emit("error", this.reason);
      }
      this.acceptFrames = false;
      const turn = this.current;
      this.finish({ status: "interrupted", text: turn?.text ?? "", refusal: false, sessionId: this.sessionId, contextTokens: turn?.contextTokens, error: this.reason });
      // CH-9: the session id is what a restart loads.
      this.emit("closed", { sessionId: this.sessionId, reason: this.reason, containmentStopped, refusedStart: this.refusedStart, resumeFailed: this.resumeFailed });
    })();
    return this.closePromise;
  }
}
