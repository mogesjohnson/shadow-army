import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { request as httpRequest } from "node:http";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { redact } from "./logs.js";
import type { OfficeEvent } from "./postOffice.js";
import type { LeaseOptions } from "./lease.js";

export interface ClientOptions {
  cwd: string;
  onEvent?: (event: OfficeEvent) => void;
  /** Dependency injection for a configured runtime entry, including subprocess contract tests. */
  command?: { file: string; args: string[] };
  /** The native mod passes its ephemeral credential on relay stdin, never argv/env/disk. */
  credential?: string;
  lease?: LeaseOptions;
  /** Called once when the post office's process ends, whether or not it emitted `closed` (C11). */
  onExit?: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void;
  /** Claude Code's own pid (PO-1, PO-7), sent in the bootstrap so a relay reloaded under it is the same starter. */
  starter?: number;
  /** SES-4: a caller that answers handoff cards (the War Table, interactive `sa live`) asks the office to hold a soldier past its line (live mode only). */
  handoffHold?: boolean;
}

/** One caller owns the process and the secret, retained only in memory and its stdin pipe. */
export class OfficeClient {
  #credential = randomBytes(32).toString("hex");
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly ready: Promise<string>;
  private closePromise?: Promise<void>;
  private ended = false;
  /** How the post office's process ended, once its exit was observed (C5); never set for a process that did not start. */
  exit?: { code: number | null; signal: NodeJS.Signals | null };

  constructor(options: ClientOptions) {
    if (options.starter !== undefined && !(Number.isSafeInteger(options.starter) && options.starter > 0)) throw new Error("starter must be a positive integer pid");
    if (options.credential !== undefined) {
      if (!/^[a-f0-9]{64}$/i.test(options.credential)) throw new Error("caller credential must contain 32 random bytes");
      this.#credential = options.credential;
    }
    const command = options.command ?? { file: process.execPath, args: [fileURLToPath(new URL("./main.js", import.meta.url))] };
    const cwd = resolve(options.cwd);
    // Windows' default child job dies with its launcher before guard finalization can run.
    // Keep the helper alive briefly to observe caller loss and close its contained sessions.
    this.child = spawn(command.file, [...command.args, "--cwd", cwd], { cwd, detached: !!options.lease || process.platform === "win32", windowsHide: true, stdio: "pipe" });
    let ready!: (url: string) => void;
    let failed!: (error: Error) => void;
    this.ready = new Promise<string>((resolve, reject) => { ready = resolve; failed = reject; });
    void this.ready.catch(() => {});
    const timer = setTimeout(() => { failed(new Error("post office did not start within 30 seconds")); void this.close(); }, 30_000);
    let diagnostic = "";
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    this.child.stderr.on("data", (chunk: Buffer) => { diagnostic = String(redact(diagnostic + chunk.toString("utf8"), [this.#credential])).slice(-4_096); });
    this.child.stdin.on("error", (error: Error) => failed(error));
    this.child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > 20 * 1024 * 1024) { failed(new Error("post office event exceeded 20 MiB")); void this.close(); return; }
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const event = JSON.parse(line) as OfficeEvent;
          if (event.type === "ready") {
            const url = (event.data as { url?: string })?.url;
            if (!url || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+$/.test(url)) throw new Error("invalid post office loopback endpoint");
            clearTimeout(timer); ready(url);
          } else options.onEvent?.(event);
        } catch (error) { failed(new Error(`post office protocol failed: ${String(error)}`)); void this.close(); }
      }
    });
    this.exited = new Promise<void>((resolve) => {
      this.child.once("error", (error) => { this.ended = true; clearTimeout(timer); failed(error); resolve(); });
      this.child.once("close", (code, signal) => { this.exit = { code, signal }; this.ended = true; clearTimeout(timer); failed(new Error(`post office ended${diagnostic ? `: ${diagnostic}` : ""}`)); resolve(); options.onExit?.(this.exit); });
    });
    this.child.stdin.end(`${JSON.stringify({ credential: this.#credential, ...(options.lease ? { mode: "mod", lease: options.lease } : { mode: "live" }), ...(options.handoffHold ? { handoffHold: true } : {}), ...(options.starter !== undefined ? { starter: options.starter } : {}) })}
`);
  }

  /** The relay exposes only this loopback endpoint; its credential stays in memory. */
  endpoint(): Promise<string> { return this.ready; }

  async request<T = unknown>(command: Record<string, unknown>): Promise<T> {
    const url = await this.ready;
    if (this.ended) throw new Error("post office is closed");
    // A send's reply arrives when its turn ends, however long that takes. Global fetch (undici)
    // fails after 300 s without response headers (W11-4); node:http has no such timeout.
    const { status, text } = await this.post(`${url}/command`, JSON.stringify(command));
    const data = JSON.parse(text) as { result?: T; error?: string };
    if (status < 200 || status > 299) throw new Error(data.error ?? `post office command failed (${status})`);
    return data.result as T;
  }

  private post(url: string, body: string): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(url, { method: "POST", headers: { Authorization: `Bearer ${this.#credential}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => {
        const decoder = new StringDecoder("utf8");
        let text = "";
        res.on("data", (chunk: Buffer) => { text += decoder.write(chunk); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: text + decoder.end() }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      // The mod closes credential stdin after bootstrap; explicitly end the caller session.
      const timer = setTimeout(() => this.child.kill("SIGKILL"), 35_000);
      try {
        if (!this.ended) {
          const ending = this.ready.then(() => this.request({ action: "shutdown" })).catch(() => {});
          await Promise.race([ending, this.exited]);
        }
        this.child.stdin.end();
        await this.exited;
      } finally { clearTimeout(timer); this.#credential = ""; }
    })();
  }
}
