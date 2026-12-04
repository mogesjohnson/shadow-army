import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";

/**
 * PO-19: the TS side of the Windows script's other operations. Each run is one script process: one JSON request line
 * on its standard input, JSON lines back on its standard output. This is the only way the post office reads or sets
 * a DACL, an owner or an ACL on Windows (no `icacls`, no `takeown`).
 */
export interface WindowsOpsOptions {
  /** The script at its fixed place in the package (PO-19), never a copy. */
  script: string;
  /** How to run it. Defaults to Windows PowerShell 5.1 by its absolute path, never on PATH. A test passes a fake. */
  launch?: (script: string) => { file: string; args: string[] };
  /** A one-shot operation that hasn't finished by then is killed and fails. Defaults to 10 s (PO-14's budget). */
  timeoutMs?: number;
}

export const defaultLaunch = (script: string) => ({
  file: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
});

export class WindowsOpError extends Error {
  constructor(message: string, readonly op: string) { super(`windows ${op}: ${message}`); }
}

type Line = Record<string, unknown>;

/** The script's JSON lines in order; a failure (bad line, bad exit, no start) rejects the next read. */
class Lines {
  private queue: Line[] = [];
  private waiting?: { resolve: (line: Line | null) => void; reject: (error: Error) => void };
  private failure: WindowsOpError | null = null;
  private ended = false;
  private buffer = "";
  private stderr = "";
  constructor(child: ChildProcessWithoutNullStreams, private readonly op: string) {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf("\n"); at >= 0; at = this.buffer.indexOf("\n")) {
        const text = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        if (!text) continue;
        try {
          const value: unknown = JSON.parse(text);
          if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
          this.push(value as Line);
        } catch { this.fail("unreadable line from the script"); }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (this.stderr.length < 4096) this.stderr += chunk; });
    child.once("error", (error) => this.fail(`could not start: ${error.message}`));
    child.once("close", (code) => {
      if (code !== 0 && code !== null) this.fail(`the script exited with code ${code}${this.stderr ? `: ${this.stderr.trim().slice(0, 200)}` : ""}`);
      this.end();
    });
  }
  private push(line: Line) {
    if (this.waiting) { const { resolve } = this.waiting; this.waiting = undefined; resolve(line); } else this.queue.push(line);
  }
  fail(message: string) { this.failure ??= new WindowsOpError(message, this.op); this.end(); }
  private end() {
    this.ended = true;
    if (!this.waiting || this.queue.length) return;
    const { resolve, reject } = this.waiting;
    this.waiting = undefined;
    if (this.failure) reject(this.failure); else resolve(null);
  }
  /** The next line, or null at a clean end. */
  next(): Promise<Line | null> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
  }
}

function start(options: WindowsOpsOptions, op: string, request: Line): { child: ChildProcessWithoutNullStreams; lines: Lines } {
  const { file, args } = (options.launch ?? defaultLaunch)(options.script);
  const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const lines = new Lines(child, op);
  // A script that ends without reading its request is reported by its exit, not by an EPIPE here.
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ op, ...request })}\n`);
  return { child, lines };
}

const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isBool = (value: unknown): value is boolean => typeof value === "boolean";

const optionalString = (value: unknown) => value === undefined || typeof value === "string";

/**
 * Runs a one-shot operation and returns its result lines; kills it past the timeout. An error line fails the operation,
 * unless `own` says it is one item's result (a folder that can't be read is its own line, PO-5).
 */
async function oneShot(options: WindowsOpsOptions, op: string, request: Line, want: number, own?: (line: Line) => boolean): Promise<Line[]> {
  const { child, lines } = start(options, op, request);
  const limit = options.timeoutMs ?? 10_000;
  const timer = setTimeout(() => { lines.fail(`no answer within ${limit} ms`); child.kill(); }, limit);
  child.stdin.end();
  try {
    const got: Line[] = [];
    for (let line = await lines.next(); line; line = await lines.next()) got.push(line);
    const failed = got.find((line) => typeof line.error === "string" && !own?.(line));
    if (failed) throw new WindowsOpError(String(failed.error), op);
    if (got.length !== want) throw new WindowsOpError(`expected ${want} line(s), got ${got.length}`, op);
    return got;
  } finally { clearTimeout(timer); child.kill(); }
}

export interface DaclResult {
  process: boolean;
  threads: number;
  /** Threads that kept their default DACL. */
  open?: number;
  /** Why the process DACL wasn't set. */
  reason?: string;
  /** The thread listing failed or stopped early; `threads` and `open` count what it saw. */
  threadError?: string;
}

/** PO-3: the post office's DACL and its threads' DACLs. The caller logs the result and goes on without a protection that wasn't set. */
export async function setProcessDacl(options: WindowsOpsOptions): Promise<DaclResult> {
  const [line] = await oneShot(options, "dacl", {}, 1);
  const { process: set, threads, open, reason, threadError } = line!;
  const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
  if (!isBool(set) || !count(threads) || !(open === undefined || count(open)) || !optionalString(reason) || !optionalString(threadError)) {
    throw new WindowsOpError("malformed result", "dacl");
  }
  return { process: set, threads, ...(open === undefined ? {} : { open }), ...(reason === undefined ? {} : { reason }), ...(threadError === undefined ? {} : { threadError }) };
}

export interface FolderRequest { path: string; /** Create it, with PO-5's owner and ACL, when missing. */ create: boolean }
export interface FolderResult {
  path: string;
  ownedByUser: boolean;
  /** Any reparse point, not only a symbolic link or a junction. */
  reparsePoint: boolean;
  created: boolean;
  /** The script removed grants beyond the owner's. */
  narrowed: boolean;
  /** The folder is missing and wasn't made. */
  exists?: false;
  /** Why it is a reparse point when a folder above it is one. */
  reason?: string;
  /** The folder couldn't be read: its own refusal, while the other folders keep their results. */
  error?: string;
}

/**
 * PO-5: one result per folder, in the order asked. A reparse point, a folder another user owns, a missing one or one with
 * an `error` is the caller's refusal: go through `ensureFolders` or `requireSafeFolders`, which make it.
 *
 * List a folder's parents before it. The script handles the folders one after another: a folder made in this batch
 * can be the parent of the next one, but a folder asked with `create` whose parent is also missing (and not listed
 * earlier with `create`) fails with "cannot find the path", and the batch is then closed: later folders are still read, but none is made or narrowed (review 189 C3, 210 C1).
 */
export async function checkFolders(options: WindowsOpsOptions, folders: FolderRequest[]): Promise<FolderResult[]> {
  if (folders.length === 0) return [];
  const lines = await oneShot(options, "folders", { folders }, folders.length, (line) => typeof line.path === "string");
  return lines.map((line, index) => {
    const { path, ownedByUser, reparsePoint, created, narrowed, exists, reason, error } = line;
    if (path !== folders[index]!.path || !isBool(ownedByUser) || !isBool(reparsePoint) || !isBool(created) || !isBool(narrowed)
      || !(exists === undefined || exists === false) || !optionalString(reason) || !optionalString(error)) {
      throw new WindowsOpError(`malformed result for ${folders[index]!.path}`, "folders");
    }
    return {
      path, ownedByUser, reparsePoint, created, narrowed,
      ...(exists === false ? { exists } : {}), ...(reason === undefined ? {} : { reason }), ...(error === undefined ? {} : { error }),
    };
  });
}

const folderProblem = (result: FolderResult): string | null =>
  result.error !== undefined ? `could not be read: ${result.error}`
  : result.reparsePoint ? (result.reason || "is a reparse point")
  : result.exists === false ? (result.reason || "is missing")
  : !result.ownedByUser ? "is owned by another user"
  : null;

/**
 * PO-5's refusal, made part of the API (review 189 C2): `results` is returned only when there is one result per
 * requested folder, in order, and none has an `error`, `exists: false`, a reparse point or another owner. Anything
 * else throws a `WindowsOpError` naming each folder and why, so a partial batch is never a pass. The caller must not
 * use a `checkFolders` array it hasn't been through this. A pass holds only when it was made: run it again before each
 * new use of the folders. A refused batch may have made or narrowed the folders before the one that failed.
 */
export function requireSafeFolders(requested: FolderRequest[], results: FolderResult[]): FolderResult[] {
  if (results.length !== requested.length) throw new WindowsOpError(`${results.length} result(s) for ${requested.length} folder(s)`, "folders");
  const problems: string[] = [];
  results.forEach((result, index) => {
    const wanted = requested[index]!.path;
    if (result.path !== wanted) problems.push(`${wanted}: result for ${result.path}, not ${wanted}`);
    else { const problem = folderProblem(result); if (problem) problems.push(`${wanted}: ${problem}`); }
  });
  if (problems.length) throw new WindowsOpError(`refused: ${problems.join("; ")}`, "folders");
  return results;
}

/** `checkFolders` then `requireSafeFolders`: the way the post office reads PO-5's folders. Parents before children. */
export async function ensureFolders(options: WindowsOpsOptions, folders: FolderRequest[]): Promise<FolderResult[]> {
  return requireSafeFolders(folders, await checkFolders(options, folders));
}

/** PO-1: each pid's creation time as the script reports it (an opaque string), or null when no process has the pid. */
export async function creationTimes(options: WindowsOpsOptions, pids: number[]): Promise<Map<number, string | null>> {
  const result = new Map<number, string | null>();
  if (pids.length === 0) return result;
  const lines = await oneShot(options, "process", { pids }, pids.length);
  lines.forEach((line, index) => {
    const { pid, created } = line;
    if (pid !== pids[index] || !(created === null || isString(created))) throw new WindowsOpError(`malformed result for pid ${pids[index]}`, "process");
    result.set(pid, created);
  });
  return result;
}

export type WatchEnd = "ended" | "pid reused" | "script exited";
export interface WatchHandle {
  /** The starter's creation time once the script has the process open; rejects when it can't be opened (that process has ended). */
  readonly started: Promise<string>;
  /** "script exited" means the run ended before it reported the end: the caller starts it again, at most once a second (PO-7). */
  readonly ended: Promise<WatchEnd>;
  /** Closes the script's standard input, which ends the run, and kills it if it stays. */
  stop(): void;
}

/**
 * PO-19's watch: the script opens the process that started the post office, reports its creation time, then its end.
 * A creation time other than `expectedCreated` (the lock's, PO-1) means that process has ended.
 */
export function watchProcess(options: WindowsOpsOptions, pid: number, expectedCreated: string): WatchHandle {
  const { child, lines } = start(options, "watch", { pid });
  let settle!: (end: WatchEnd) => void;
  const ended = new Promise<WatchEnd>((resolve) => { settle = resolve; });
  let began!: (created: string) => void, refused!: (error: Error) => void;
  const started = new Promise<string>((resolve, reject) => { began = resolve; refused = reject; });
  started.catch(() => {});
  const release = () => { child.stdin.end(); setTimeout(() => child.kill(), 1_000).unref(); };
  const finish = (end: WatchEnd) => { settle(end); release(); };
  void (async () => {
    try {
      let seen = false;
      for (let line = await lines.next(); line; line = await lines.next()) {
        if (line.event === "started" && !seen && isString(line.created)) {
          seen = true;
          began(line.created);
          if (line.created !== expectedCreated) return finish("pid reused");
        } else if (line.event === "gone" && !seen) {
          refused(new WindowsOpError(`the starter could not be opened${isString(line.reason) ? `: ${line.reason}` : ""}`, "watch"));
          return finish("ended");
        } else if (line.event === "ended" && seen) return finish("ended");
        else throw new WindowsOpError("unexpected line", "watch");
      }
      refused(new WindowsOpError("the script ended before reporting", "watch"));
      finish("script exited");
    } catch (error) {
      refused(error as Error);
      finish("script exited");
    }
  })();
  return { started, ended, stop: release };
}
