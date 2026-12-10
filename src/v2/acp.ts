import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { ChannelEvent, ChannelOptions, NativeError, TurnResult } from "./channel.js";
import { resolveLaunch, spawnManagedProcess, type ManagedProcess } from "./processTree.js";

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

/** What differs between ACP agents that a vendor adapter names once. */
export interface AcpVendor {
  /** The CLI's name, in messages and the default launch target. */
  cli: string;
  /** CH-8: the version this adapter's frames were read from. */
  fixtureVersion: string;
  /** CH-9: how the agent reopens a session: `session/load` replays it, `session/resume` does not. */
  resumeMethod: "session/load" | "session/resume";
}

export interface PendingTurn {
  resolve: (result: TurnResult) => void;
  text: string;
  /** Set when `session/prompt` is sent: a resume's replayed history before then is not this turn's. */
  prompted: boolean;
  stopped: boolean;
  contextTokens?: number;
}

/**
 * CH-4: one long-lived ACP agent process, one session, one `session/prompt` per message. A vendor adapter names its CLI,
 * its arguments and the parts of the protocol where agents differ.
 */
export abstract class AcpChannel {
  protected readonly process: Promise<ManagedProcess>;
  protected readonly ready: Promise<void>;
  protected readonly requests = new Map<string, { resolve: (result: Frame) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
  /** CH-6: open `session/request_permission` requests, by the id the event names, to the agent's own JSON-RPC id. */
  protected readonly approvals = new Map<string, unknown>();
  protected readonly decoder = new StringDecoder("utf8");
  protected readonly stderrDecoder = new StringDecoder("utf8");
  /** The end of the agent's standard error, redacted, for the message of a lost process. */
  protected stderrTail = "";
  protected buffer = "";
  protected nextId = 1;
  protected current?: PendingTurn;
  protected sessionId?: string;
  protected closePromise?: Promise<void>;
  protected closed = false;
  protected acceptFrames = true;
  protected badLines = 0;
  protected reason: NativeError;
  protected stopTimer?: NodeJS.Timeout;
  protected stdout?: Readable;
  protected stderr?: Readable;
  protected paused = false;
  protected managed?: ManagedProcess;
  protected model?: string;
  protected stderrDone: Promise<void> = Promise.resolve();
  protected stdoutDone: Promise<void> = Promise.resolve();
  protected refusedStart = false;
  protected containmentFailed = false;
  protected resumeFailed = false;

  constructor(protected readonly options: AcpChannelOptions, protected readonly vendor: AcpVendor) {
    this.reason = { kind: "transport", message: `${vendor.cli} channel closed` };
    this.process = this.spawn();
    this.ready = this.open();
    void this.ready.catch((error: unknown) => {
      const flags = error as { refusedStart?: boolean; containmentFailed?: boolean; rpcError?: unknown } | undefined;
      if (flags?.refusedStart) this.refusedStart = true;
      if (flags?.containmentFailed) this.containmentFailed = true;
      const kind = flags?.rpcError ? acpNativeError(this.vendor.cli, flags.rpcError).kind : flags?.refusedStart ? "other" : "transport";
      return this.failTransport(error instanceof Error ? error.message : String(error), kind);
    });
  }

  protected async spawn(): Promise<ManagedProcess> {
    const command = this.options.command;
    if (command && !isAbsolute(command.file)) throw Object.assign(new Error(`${this.vendor.cli} command ${command.file} is not an absolute path`), { refusedStart: true });
    let launch;
    try { launch = await resolveLaunch(command?.file ?? this.vendor.cli, this.options.cwd, this.options.env ?? process.env); }
    catch (error) {
      const message = !command && (error as NodeJS.ErrnoException).code === "ENOENT" ? `${this.vendor.cli} was not found on PATH outside the soldier's folder; install ${this.vendor.cli}` : `${this.vendor.cli} cannot be started: ${error instanceof Error ? error.message : String(error)}`;
      throw Object.assign(new Error(message), { refusedStart: true });
    }
    if (launch.dropped.length) this.emit("raw", { type: "path", dropped: launch.dropped });
    let child: ManagedProcess;
    try { child = await spawnManagedProcess({ file: launch.file, identity: launch.real, args: this.args(), cwd: this.options.cwd, env: launch.env }); }
    catch (error) {
      const flags = error as { launchRefused?: boolean; containmentFailed?: boolean } | undefined;
      if (flags?.launchRefused) throw Object.assign(error as Error, { refusedStart: true });
      if (flags?.containmentFailed) throw Object.assign(new Error(`${this.vendor.cli} process containment failed to start: ${(error as Error).message}`), { containmentFailed: true });
      throw error;
    }
    if (child.droppedPath.length) this.emit("raw", { type: "path", dropped: child.droppedPath });
    return child;
  }

  /** The CLI's arguments for this soldier's autonomy (CH-4, CH-7). */
  protected abstract args(): string[];
  protected abstract open(): Promise<void>;
  protected abstract failTransport(message: string, kind?: NativeError["kind"]): Promise<void>;

  protected emit(type: ChannelEvent["type"], data: unknown): void {
    this.options.onEvent({ type, data });
  }
}
