import { spawn } from "node:child_process";
import type { Writable } from "node:stream";

/** PO-1's creation stamp of a process, or null when no process has the pid. */
export type StampOf = (pid: number) => Promise<string | null>;

export interface StarterWatchOptions {
  /** The process that started the post office, and its creation stamp when it started it (PO-1's lock). */
  pid: number;
  startTime: string;
  startTimeOf: StampOf;
  /** Starts the shutdown. Called at most once. */
  onEnded: (why: "ended" | "pid reused") => void;
  /** 1 s, so the shutdown starts within 2 s of the starter's end (PO-7, M1-AC1). */
  intervalMs?: number;
  /** The stamp is read every n-th check; reading it can spawn a process (PowerShell on Windows). */
  stampEvery?: number;
  /** Whether any process has the pid. Defaults to `process.kill(pid, 0)`. */
  alive?: (pid: number) => boolean;
  timer?: { every(ms: number, fn: () => void): () => void };
}

const realAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};

const realTimer = { every(ms: number, fn: () => void) { const id = setInterval(fn, ms); id.unref(); return () => clearInterval(id); } };

/**
 * PO-7's watch: the starter ends, or a new process has its pid with another start time, and the shutdown starts.
 * It counts no time, so a post office stopped (`SIGSTOP`) and continued sees a living starter and runs on.
 */
export function watchStarter(options: StarterWatchOptions): { stop(): void } {
  const { pid, startTime, startTimeOf, onEnded, intervalMs = 1_000, alive = realAlive, timer = realTimer } = options;
  const stampEvery = Math.max(1, options.stampEvery ?? (process.platform === "linux" ? 1 : 5));
  let done = false;
  let ticks = 0;
  let reading = false;
  const end = (why: "ended" | "pid reused") => { if (done) return; done = true; cancel(); onEnded(why); };
  const cancel = timer.every(intervalMs, () => {
    if (done) return;
    if (!alive(pid)) return end("ended");
    if (++ticks % stampEvery !== 0 || reading) return;
    reading = true;
    startTimeOf(pid).then((now) => {
      if (now === null) end("ended");
      else if (now !== startTime) end("pid reused");
    }, () => {}).finally(() => { reading = false; });
  });
  return { stop() { done = true; cancel(); } };
}

// The helper's whole job: blocking writes of its stdin to the inherited output. It ends on the first failure.
const OUTPUT_HELPER = `const { writeSync } = require("node:fs");
const nap = new Int32Array(new SharedArrayBuffer(4));
process.stdin.on("data", (bytes) => {
  for (let at = 0; at < bytes.length;) {
    try { at += writeSync(1, bytes, at); }
    catch (error) { if (error.code !== "EAGAIN") process.exit(1); Atomics.wait(nap, 0, 0, 5); }
  }
});`;

export interface OutputTransport {
  /** Never blocks; its `writableLength` is every byte the helper has not yet taken. */
  readonly stream: Writable;
  /** Ends the output: waits up to `ms` for what is queued to be written, then ends the helper either way. */
  close(ms?: number): Promise<void>;
}

/**
 * PO-7's nonblocking event transport. Node makes a pipe on stdout blocking on Windows, so a reader that stops
 * reading would hold the whole event loop (renewals, the watch, every soldier). A thread cannot help: the
 * process's exit waits for a thread stuck in that write, so the post office could never exit. Here a helper
 * process inherits the output and does the blocking writes; the post office writes to the helper's stdin, an
 * asynchronous pipe whose queue `eventWriter` budgets (plus the pipes' OS buffers). `close` lets a stalled
 * helper go, so the post office still exits with its own code. A helper that cannot start or that dies mid-write
 * errors the stream, which `eventWriter` takes as a lost output. `options` are for tests.
 */
export function outputTransport(options: { command?: string; script?: string } = {}): OutputTransport {
  const helper = spawn(options.command ?? process.execPath, ["-e", options.script ?? OUTPUT_HELPER], { stdio: ["pipe", "inherit", "ignore"], windowsHide: true });
  const exited = new Promise<void>((done) => { helper.once("exit", () => done()); helper.once("error", () => done()); });
  // A helper that cannot start loses the output, as a failed write does.
  helper.once("error", (error) => helper.stdin.destroy(error));
  return {
    stream: helper.stdin,
    async close(ms = 2_000) {
      helper.stdin.end();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<boolean>((done) => { timer = setTimeout(() => done(true), ms); });
      if (await Promise.race([exited.then(() => false), late])) helper.kill();
      clearTimeout(timer);
      helper.unref();
    },
  };
}

/** The watch's own event-backlog bound (not PO-7's): past 16 MiB of events not yet written, the post office stops reading its soldiers' output. */
export const EVENT_BACKLOG_LIMIT = 16 * 1024 * 1024;

export interface EventWriter {
  /** Queues one line without blocking; dropped once the output is lost. */
  write(line: string): void;
  readonly lost: boolean;
  /** True while more than the limit waits unwritten. */
  readonly full: boolean;
}

/**
 * PO-7's event stream. Writes never block the event loop's other work. A write that fails, as with `EPIPE` once
 * Claude Code has been killed, never ends the post office: writing stops, `onLost` runs once, and the post office
 * runs on until the watch or the lease starts the shutdown. `onBacklog(true)` past the limit, `(false)` once drained.
 */
export function eventWriter(
  stream: Writable,
  options: { limit?: number; onLost?: (error: unknown) => void; onBacklog?: (full: boolean) => void } = {},
): EventWriter {
  const { limit = EVENT_BACKLOG_LIMIT, onLost, onBacklog } = options;
  let lost = false;
  let full = false;
  const lose = (error: unknown) => {
    if (lost) return;
    lost = true;
    if (full) { full = false; onBacklog?.(false); }
    onLost?.(error);
  };
  stream.on("error", lose);
  stream.on("drain", () => { if (full && !lost) { full = false; onBacklog?.(false); } });
  return {
    write(line) {
      if (lost) return;
      // A stream that was destroyed, as when its helper ended, raises no 'error' on a write: the loss is seen here.
      if (stream.destroyed) return lose(Object.assign(new Error("the output stream was destroyed"), { code: "ERR_STREAM_DESTROYED" }));
      try { stream.write(line); } catch (error) { lose(error); return; }
      if (!full && stream.writableLength > limit) { full = true; onBacklog?.(true); }
    },
    get lost() { return lost; },
    get full() { return full; },
  };
}
