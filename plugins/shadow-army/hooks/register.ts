import type {
  EngineInterface, HookStream, ProcessSpawnChunk, ProcessSpawnResult, Register, Timer,
} from "claude-code";
import type { TurnResult } from "../../../src/v2/channel.js";
import { sanitize } from "../../../src/v2/sanitize.js";
import { isTrustRow, policyRowLines, SOLDIER_POLICY, trustHashes, type TrustRow } from "../../../src/v2/trustRows.js";

interface Runtime {
  session: string;
  cwd: string;
  /** The canonical repository root the relay reports; the post office keeps `.shadow` there (M1-AC25). */
  root?: string;
  credential: string;
  closing: boolean;
  /** The `session.end` reason the army was released with, kept for a relay that reports ready afterwards. */
  releaseReason?: string;
  ready: Promise<void>;
  accept: () => void;
  reject: (error: Error) => void;
  url?: string;
  stream?: HookStream<ProcessSpawnChunk, ProcessSpawnResult>;
  deadline?: Timer;
  heartbeat?: Timer;
  /** The renewal now waiting for its answer, if any; it stops counting as waiting after 5 s (HOST-2). */
  renewing?: symbol;
  diagnostic: string;
  finished?: Promise<void>;
  /** PO-16: the post office's own `closed` event reached the relay, so it shut down and the sweep is not needed. */
  shutdown?: boolean;
  /** The mod ended the relay itself (`fail`); the post office may still run, so its end is no sign of a crash. */
  abandoned?: boolean;
  /** ARM-7: the folder's latest trust card; a use that meets it while it is open waits on its answer. */
  card?: Card;
  /** C3: the requests now in flight, each with the first card drawn while it was, whose answer it takes. */
  uses: Set<{ met?: Card }>;
  /** The Node.js executable vetted for this start (HOST-2); the relay runs with it. */
  node: string;
  /** The startup step now under way, for the line that names a stall (HOST-2). */
  step: string;
  /** Set once a request to the post office got an answer: a later failed fetch is then not a host policy refusal. */
  reached: boolean;
  /** The one line that stopped the army because Claude Code refused a fetch; nothing is sent after it. */
  refused?: string;
  /** Ending the relay: `ended` once its end was seen, else `failed` or `late` (not seen in 30 s). */
  cleanup?: Promise<RelayEnd>;
  /** Reading the relay's stream; it settles only when the relay has ended. */
  relay?: Promise<void>;
  /** A next start waits for this: the relay's end, or a stalled start's decision to refuse (C5). */
  barrier: Promise<void>;
  lift: () => void;
  /** The relay's own terminal result, once its stream ended without failing (C5). */
  exit?: ProcessSpawnResult;
  /** Reading or processing the relay's stream failed: it was abandoned, so its post office's end was not seen (C5). */
  broken?: boolean;
  /** The post office's exit as the relay observed it: the only proof that it closed (C5). */
  officeExit?: { code: number | null; signal: string | null };
}

/** How a process ended, in words. */
const ending = (exit?: { code: number | null; signal: string | null }): string =>
  !exit ? "no exit result" : exit.signal ? `signal ${exit.signal}` : exit.code === null ? "no exit code" : `exit code ${exit.code}`;

/** Why a relay's end does not show its post office closed, or `undefined` when it does or the relay has not ended (C5). */
function unseen(runtime: Runtime): string | undefined {
  if (runtime.officeExit) return undefined;
  if (runtime.broken) return "failed before it could close its post office";
  if (runtime.exit) return `ended (${ending(runtime.exit)}) without confirming that its post office closed`;
  return undefined;
}
const heldBack = (runtime: Runtime, why: string): string =>
  `Shadow Army won't start the army: the last relay ${why} (step: ${runtime.step}), so its post office may still be running`;

// These values stay in this module's private environment. $.store writes a file,
// and $.state is readable by other plugins; neither may hold the Monarch secret.
let active: Runtime | undefined;
const retiring = new Set<Runtime>();
/** HOST-2 / M1-AC9: set at `session.start` of a session that is not the owner's interactive one; the mod then does nothing. */
let inert = false;
const RENEW_EVERY_MS = 10_000;
const RENEW_WAIT_MS = 5_000;
/** `session.end` reasons that keep the army running (HOST-2, PO-7). */
const KEEPS_ARMY = new Set(["clear", "resume"]);
/** HOST-2: each `--version` run ends after 10 s, and a post office that never reports ready is ended after 60 s. */
const VERSION_WAIT_MS = 10_000;
/** PO-16: the sweep ends a tree within 10 s; the mod gives the whole one-shot process three times that. */
const SWEEP_WAIT_MS = 30_000;
const READY_WAIT_MS = 60_000;
/** C5: how long a timed-out sweep's stop may take to confirm; until the sweep is seen to end, `unconfirmedStop` refuses every restart. */
const STOP_WAIT_MS = 10_000;
let unconfirmedStop: { message: string } | undefined;
/** C5: a process's exit as its stream reports it, an exit code or a signal; anything else is no evidence that it ended. */
const exited = (result: unknown): boolean => {
  const { code, signal } = (result ?? {}) as { code?: unknown; signal?: unknown };
  return (Number.isInteger(code) && signal === null) || (code === null && typeof signal === "string" && signal !== "");
};
/** The post office's own lease (PO-7): past it the post office has ended itself, whatever the host confirmed. */
const CLEANUP_WAIT_MS = 30_000;
type RelayEnd = "ended" | "failed" | "late";
/** C5: set while a relay's end is unconfirmed; every start is refused with it until that end is seen. */
let unconfirmedEnd: string | undefined;
/** Claude Code's own words for a refused fetch; a later rejection with these is a policy change, not transport. */
const POLICY_WORDS = /\b(?:polic|refus|not allow|denied|disabled)/i; // `\b`: a socket's ECONNREFUSED is transport
const MIN_HOST = [2, 1, 294];
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
const NO_PROXY_VARIABLES = ["NO_PROXY", "no_proxy"];
/** The preflight passed in this process; HOST-2 checks before the first start only. */
let checked = false;
/** Counts army-ending `session.end` events; a start begun before one is abandoned rather than published. */
let ends = 0;

function safeText(value: unknown, credential = ""): string {
  let text = String(value);
  if (credential) text = text.replace(new RegExp(credential, "gi"), "[redacted]");
  // Keep errors safe even after a runtime's private credential has been cleared.
  return text.replace(/\b[a-f0-9]{64}\b/gi, "[redacted]")
    .replace(/(Bearer\s+)[^\s"'\\]+/gi, "$1[redacted]");
}

function cancelTimers(runtime: Runtime): void {
  runtime.deadline?.cancel();
  runtime.heartbeat?.cancel();
  runtime.deadline = undefined;
  runtime.heartbeat = undefined;
}

/** A foreground command. C10, HOST-2: it checks retirement at dispatch, so nothing is sent once Claude Code refused. */
async function post($: EngineInterface, runtime: Runtime, command: Record<string, unknown>): Promise<unknown> {
  if (runtime.refused) throw new Error(runtime.refused);
  if (runtime.closing) throw new Error("The army ended before the command could run");
  return transmit($, runtime, command);
}

/** Sends `command` whatever the army's state; only the intentional lease release uses it directly. */
async function transmit($: EngineInterface, runtime: Runtime, command: Record<string, unknown>): Promise<unknown> {
  if (runtime.refused) throw new Error(runtime.refused);
  if (!runtime.url || !runtime.credential) throw new Error("post office is not connected");
  let response: { ok: boolean; status: number; text: string };
  try {
    response = await $.http.fetch(`${runtime.url}/command`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runtime.credential}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    runtime.reached = true;
  } catch (error) {
    const words = safeText(error instanceof Error ? error.message : error, runtime.credential);
    // A policy refusal is the same for every request, so a request that fails before any got an answer, or that carries the host's policy words, is one (HOST-2).
    // After an answer, a failed fetch is ordinary transport: this command fails, a renewal is skipped, and the army goes on (PO-7).
    if (!runtime.closing && (!runtime.reached || POLICY_WORDS.test(words))) refuse($, runtime, words);
    throw new Error(words);
  }
  try {
    const body = JSON.parse(response.text) as { result?: unknown; error?: unknown };
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `post office command failed (${response.status})`);
    return body.result;
  } catch (error) {
    throw new Error(safeText(error instanceof Error ? error.message : error, runtime.credential));
  }
}

async function release($: EngineInterface, runtime: Runtime, reason?: string): Promise<void> {
  // Stop renewals before a network wait: session.end shares the native 1.5s
  // deadline, and /clear keeps the Claude process/module alive afterwards.
  runtime.closing = true;
  runtime.releaseReason ??= reason;
  cancelTimers(runtime);
  runtime.reject(new Error("Claude session ended before the post office was ready"));
  retiring.add(runtime);
  if (active === runtime) active = undefined;
  if (runtime.url) await transmit($, runtime, { action: "release", session: runtime.session, ...(reason ? { reason } : {}) });
  // The relay remains drained while the detached helper finishes cleanup. If
  // native unload kills the relay first, the independent helper's lease expires.
}

function fail($: EngineInterface, runtime: Runtime, error: unknown, keepRelay = false): void {
  const message = safeText(error, runtime.credential);
  const wasClosing = runtime.closing;
  runtime.closing = true;
  cancelTimers(runtime);
  runtime.reject(new Error(message));
  if (active === runtime) active = undefined;
  // C5: every failed start retires behind the barrier, so the next start waits for its cleanup; a relay that ended
  // or broke without reporting its post office's exit refuses every start (the stall's own words win while it decides).
  retiring.add(runtime);
  const why = unseen(runtime);
  if (why) unconfirmedEnd = heldBack(runtime, why);
  if (!wasClosing) uiLog($, prefixed(message), runtime.credential);
  runtime.abandoned = true;
  // The native stream owns only the relay. Returning it cannot skip the
  // detached post office's independent expiry/containment/finalization path.
  // `finished` waits for this, so a new start waits until the relay's end is confirmed.
  if (runtime.stream && !keepRelay) runtime.cleanup ??= endRelay($, runtime);
}

/** Claude Code refused a fetch: send nothing more and stop renewing, and leave the relay alone, so the lease ends the post office and the relay ends with it (HOST-2, PO-7). */
function refuse($: EngineInterface, runtime: Runtime, words: string): void {
  const line = `Shadow Army can't reach its post office: Claude Code refused the request (${words || "your organization's policy doesn't allow web fetch"})`;
  runtime.refused = line;
  retiring.add(runtime);
  fail($, runtime, line, true);
}

/**
 * Ends the relay after a failure. The host may kill it outright, so this confirms the relay's end only, not its
 * post office's (whose lease then ends it, PO-7). A timer is never taken as confirmation: a failed or late end
 * refuses every start until the host confirms it, which may be never (then the army stays refused, C5). A relay whose
 * post office's exit went unseen keeps `fail`'s refusal whatever the cleanup gives: only that exit could lift it (C5, review 45).
 */
async function endRelay($: EngineInterface, runtime: Runtime): Promise<RelayEnd> {
  let timer: Timer | undefined;
  const bound = new Promise<"late">((done) => { timer = $.clock.after(CLEANUP_WAIT_MS, () => done("late")); });
  const ended = Promise.resolve(runtime.stream?.return({ code: null, signal: null })).then(() => "ended" as const, () => "failed" as const);
  const outcome = await Promise.race([ended, bound]);
  timer?.cancel();
  if (outcome === "ended" || unseen(runtime)) return outcome;
  unconfirmedEnd = `Shadow Army won't start the army: the last relay's end ${outcome === "failed" ? "failed" : `was not confirmed in ${CLEANUP_WAIT_MS / 1000} s`} at step: ${runtime.step}, so its post office may still be running`;
  const mine = unconfirmedEnd;
  if (outcome === "late") void ended.then((how) => { if (how === "ended" && unconfirmedEnd === mine) unconfirmedEnd = undefined; });
  return outcome;
}

/** One renewal. The army's id stays the army's after `/clear`, `/resume` or `/branch` gives Claude another, so it is never compared with `$.session.id()`. A failed renewal stops nothing: the next goes at its time. */
function renew($: EngineInterface, runtime: Runtime): void {
  if (runtime.closing || runtime.renewing) return;
  const mine = Symbol("renewal");
  runtime.renewing = mine;
  const waiting = $.clock.after(RENEW_WAIT_MS, () => { if (runtime.renewing === mine) runtime.renewing = undefined; });
  void post($, runtime, { action: "renew", session: runtime.session }).catch(() => {}).finally(() => {
    waiting.cancel();
    if (runtime.renewing === mine) runtime.renewing = undefined;
  });
}

function event($: EngineInterface, runtime: Runtime, line: string): void {
  const value = JSON.parse(line) as { type?: string; soldier?: string; data?: Record<string, unknown>; url?: string };
  if (!value || typeof value !== "object" || typeof value.type !== "string") throw new Error("invalid post office event");
  if (value.type === "post_office_exit") {
    const exit = (value.data ?? {}) as { code?: unknown; signal?: unknown };
    const code = exit.code === null || Number.isInteger(exit.code) ? exit.code as number | null : undefined;
    const signal = exit.signal === null || typeof exit.signal === "string" ? exit.signal as string | null : undefined;
    if (runtime.officeExit || value.soldier || code === undefined || signal === undefined) throw new Error("invalid post office exit event");
    runtime.officeExit = { code, signal };
    return;
  }
  if (value.type === "ready") {
    if (runtime.url) throw new Error("post office sent ready more than once");
    const url = value.data?.url ?? value.url;
    if (typeof url !== "string" || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+$/.test(url)) throw new Error("invalid post office loopback endpoint");
    const root = value.data?.root;
    if (typeof root !== "string" || !root) throw new Error("post office sent no repository root");
    runtime.url = url;
    runtime.root = root;
    runtime.deadline?.cancel();
    runtime.deadline = undefined;
    if (runtime.closing) {
      // An end event may beat relay startup. Release a late ready helper too.
      void transmit($, runtime, { action: "release", session: runtime.session, ...(runtime.releaseReason ? { reason: runtime.releaseReason } : {}) }).catch(() => {});
      return;
    }
    runtime.heartbeat = $.clock.every(RENEW_EVERY_MS, () => renew($, runtime));
    runtime.accept();
    return;
  }
  if (value.type === "closed" && !value.soldier) runtime.shutdown = true;
  // PO-5: a gap in a log gets one line in Claude's transcript, also while the office closes. The post office sends one event a gap.
  if (value.type === "log_failed") {
    // C18: a refused opening write is marked `refused`; the /send refusal already shows it, so a second line would double it.
    if (value.data?.refused === true) return;
    // Only what would break the line becomes a space: \s would also swallow Cc and Cf characters that SEC-6 shows.
    const reason = String(value.data?.reason ?? "unknown error").replace(/[\n\t\u2028\u2029]+/g, " ");
    $.ui.log(safeText(show(`Shadow Army: logs not written · ${reason}`), runtime.credential));
    return;
  }
  // M1 observes the event stream without adding another model turn/context.
  // The richer pane and transcript cards belong to the later mod milestones.
  // A CLI backing off before an API retry shows as a retry, not as an error: its own plain line.
  if (!runtime.closing && value.type === "notice" && typeof value.data?.message === "string") {
    $.ui.log(safeText(`Shadow Army: ${value.data.message}`, runtime.credential));
    return;
  }
  // ARM-9 start lines: `policy` comes before `ready`, the soldier's line and note after it. Each carries its own readable message.
  if (!runtime.closing && POLICY_LINES.has(value.type)) {
    if (typeof value.data?.message === "string" && value.data.message) $.ui.log(safeText(`Shadow Army: ${boundPolicyLine(value.data.message)}`, runtime.credential));
    return;
  }
  if (!runtime.closing && ["error", "channel_down", "containment_uncertain"].includes(value.type)) {
    uiLog($, `Shadow Army${value.soldier ? ` · ${value.soldier}` : ""}: ${JSON.stringify(value.data)}`, runtime.credential);
  }
}

/** PO-16: a dead post office's army takes no renewal or command, and a restart waits (in `ensure`) until its sweep settles. */
function retire(runtime: Runtime): void {
  runtime.closing = true;
  cancelTimers(runtime);
  runtime.reject(new Error("the post office stopped unexpectedly"));
  retiring.add(runtime);
  if (active === runtime) active = undefined;
}

/**
 * PO-16's sweep launcher, given the folder. Off in this build (Codex review 20, C1/C2): the real caller must run
 * the vetted absolute Node path from the shared preflight (#128) and the sweep's safe cleanup (#132), and neither
 * has landed in this stack. Until then a dead office is reported and nothing is launched; the integration that
 * merges #128 and #132 sets the real launcher here, and tests inject a fake one.
 */
type SweepLauncher = (cwd: string) => HookStream<ProcessSpawnChunk, ProcessSpawnResult>;
let launchSweep: SweepLauncher | undefined;
export function useSweepLauncher(launch: SweepLauncher | undefined): void { launchSweep = launch; }

const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** What the one-shot sweep did, in words, from its exit and its one JSON line (the report of `src/v2/contain/sweep.ts`). */
async function sweepOutcome($: EngineInterface, runtime: Runtime): Promise<string> {
  if (!launchSweep) return "the sweep is off in this build, so nothing was ended; what it left is unknown";
  const stream = launchSweep(runtime.cwd);
  let timer: Timer | undefined;
  const late = new Promise<"late">((done) => { timer = $.clock.after(SWEEP_WAIT_MS, () => done("late")); });
  const read = (async () => {
    let out = "";
    const chunks = stream[Symbol.asyncIterator]();
    for (;;) {
      const next = await chunks.next();
      if (next.done) return { out, result: next.value as ProcessSpawnResult | undefined };
      if (next.value.stream === "stdout") out += next.value.text;
    }
  })();
  /**
   * C5/C7: the sweep was launched but its end is unknown (no answer in time, a read that failed, or one that ended with
   * no exit code or signal), so stop it, and refuse restarts until a terminal exit from the stop or a later read proves it
   * ended. A rejected or pending stop, or one that just echoes its argument, keeps the barrier. A launcher that throws
   * started nothing (a confirmed launch failure), so it reaches `sweep`'s catch and needs no barrier.
   */
  const unknownEnd = async (what: string): Promise<string> => {
    const barrier = { message: `Shadow Army won't restart the army: ${what} and its stop could not be confirmed, so it may still be running` };
    unconfirmedStop = barrier;
    const lift = (): void => { if (unconfirmedStop === barrier) unconfirmedStop = undefined; };
    void read.then(({ result }) => { if (exited(result)) lift(); }, () => {});
    const stop = stream.return({ code: null, signal: null })
      .then((step) => step.done && exited(step.value) ? "stopped" as const : "unconfirmed" as const, () => "failed" as const);
    void stop.then((how) => { if (how === "stopped") lift(); });
    let stopTimer: Timer | undefined;
    const stopLate = new Promise<"late">((done) => { stopTimer = $.clock.after(STOP_WAIT_MS, () => done("late")); });
    const stopped = await Promise.race([stop, stopLate]).finally(() => stopTimer?.cancel());
    if (stopped === "stopped") return `${what} and was stopped; what it left is unknown`;
    if (unconfirmedStop !== barrier) return `${what} and has since exited; what it left is unknown`;
    return `${what} and ${stopped === "failed" ? "its stop failed" : stopped === "late" ? `its stop was not confirmed in ${STOP_WAIT_MS / 1000} s` : "its stop was not confirmed"}; what it left is unknown, and the army won't restart until it is`;
  };
  // The deadline settles this wait even when the iterator can't settle `next()` after `return()`.
  const outcome = await Promise.race([read.catch((error: unknown) => ({ error })), late]).finally(() => timer?.cancel());
  if (outcome === "late") return unknownEnd(`the sweep gave no answer in ${SWEEP_WAIT_MS / 1000} s`);
  if ("error" in outcome) return unknownEnd(`the sweep's output could not be read (${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)})`);
  if (!exited(outcome.result)) return unknownEnd("the sweep ended without an exit code or signal");
  const code = outcome.result?.code;
  const lastLine = outcome.out.split("\n").map((line) => line.trim()).filter(Boolean).pop() ?? "";
  let report: { ended?: unknown; left?: unknown; unhandled?: unknown; error?: unknown } | undefined;
  try { report = JSON.parse(lastLine); } catch { report = undefined; }
  if (code === 2) return `this system can't end what it left${typeof report?.error === "string" ? ` (${report.error})` : ""}`;
  if (code !== 0 && code !== 1) return code == null ? "the sweep was stopped before it finished; what it left is unknown" : `the sweep exited with code ${code}; what it left is unknown`;
  if (!report || typeof report !== "object" || !Array.isArray(report.ended) || !Array.isArray(report.left) || typeof report.unhandled !== "number") {
    return "the sweep's report could not be read";
  }
  // Zero ended is "found nothing" only when nothing is left either (C4).
  const parts = [report.ended.length ? `the sweep ended ${counted(report.ended.length, "process", "processes")} it left`
    : report.left.length ? "the sweep ended nothing" : "the sweep found nothing it left running"];
  if (report.left.length) parts.push(`${counted(report.left.length, "process is", "processes are")} still running`);
  if (report.unhandled) parts.push(`${counted(report.unhandled, "record", "records")} could not be handled`);
  if (code === 1 && parts.length === 1) parts.push("the sweep says something is left");
  return parts.join("; ");
}

/** PO-16: the post office's output ended with no shutdown event, so run the one-shot sweep for its folder and write exactly one transcript line. It never throws. */
async function sweep($: EngineInterface, runtime: Runtime, cut: boolean): Promise<void> {
  let outcome: string;
  try { outcome = await sweepOutcome($, runtime); } catch (error) { outcome = `the sweep failed: ${error instanceof Error ? error.message : error}`; }
  // PO-16 wants one transcript line, and SEC-6 keeps newlines, so fold every line break and its indent to one space first (C4).
  const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ").trim();
  const diagnostic = oneLine(runtime.diagnostic) ? ` · ${oneLine(runtime.diagnostic).slice(-300)}` : "";
  try { $.ui.log(sanitize(safeText(oneLine(`Shadow Army: the post office stopped unexpectedly${cut ? " mid-event" : ""}; ${outcome}${diagnostic}`), runtime.credential))); } catch { /* the line is best effort */ }
}

async function consume($: EngineInterface, runtime: Runtime): Promise<void> {
  const entry = `${$.plugin.root}/../../dist/v2/modRelay.js`;
  runtime.step = "looking for the relay's file";
  if (!await $.fs.exists(entry)) throw new Error("Shadow Army runtime is missing; run npm run build in its repository");
  if (runtime.closing) return;
  runtime.step = "starting the relay";
  runtime.stream = $.process.spawn({
    argv: [runtime.node, entry, "--cwd", runtime.cwd],
    cwd: runtime.cwd,
    input: `${JSON.stringify({ credential: runtime.credential, session: runtime.session })}\n`,
  });
  runtime.step = "waiting for its ready event";
  let buffer = "";
  try {
    // Native chunks are decoded UTF-8 pieces, not JSON lines. Keep pulling after
    // the initiating command returns; its return alone does not end this child.
    // Read by hand, not `for await`: the terminal result is the relay's own report of how it ended (C5).
    for (;;) {
      let step: IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>;
      try { step = await runtime.stream.next(); } catch (error) { runtime.broken = true; throw error; }
      if (step.done) { runtime.exit = step.value; break; }
      const chunk = step.value;
      if (chunk.stream === "stderr") {
        runtime.diagnostic = safeText(runtime.diagnostic + chunk.text, runtime.credential).slice(-4_096);
        continue;
      }
      buffer += chunk.text;
      if (new TextEncoder().encode(buffer).byteLength > 20 * 1024 * 1024) throw new Error("post office event exceeded 20 MiB");
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.trim()) event($, runtime, line);
      }
    }
    // PO-16: the office's own closed event, not what the mod asked for, says whether it shut down; a cut-off last event is a crash too.
    // Only an office this relay had ready (its `url`) can crash: an end before ready, such as a lock refusal, is a refused start.
    if (runtime.url && !runtime.shutdown && !runtime.abandoned) {
      const released = runtime.closing;
      retire(runtime);
      await sweep($, runtime, Boolean(buffer.trim()));
      // A relay the mod released that ends without its post office's exit still holds every restart back (C5).
      if (released && !runtime.officeExit) throw new Error(`post office relay ${unseen(runtime)}`);
      return;
    }
    if (buffer.trim()) throw new Error("post office ended with an incomplete event");
    if (!runtime.closing) throw new Error(`post office relay ended${runtime.diagnostic ? `: ${runtime.diagnostic}` : ""}`);
    // A relay ended from outside also returns a terminal result: only one that confirms its post office's exit is a shutdown (C5).
    if (!runtime.officeExit) throw new Error(`post office relay ${unseen(runtime)}`);
  } catch (error) {
    // Any failure after launch abandons the stream: a chunk read but not processed (malformed, oversized) is as
    // unseen as a failed read, and the relay's later return proves only the relay's end (C5, review 35).
    if (!runtime.exit) runtime.broken = true;
    throw error;
  } finally {
    cancelTimers(runtime);
  }
}

/** What one `--version` run gave: the version as numbers, or why there is none (HOST-2). */
type Probe = { version: number[] } | { problem: string } | "late";

/** Runs `<exe> --version` and reads the first line with `pattern`. The run counts only if it exited 0, and ends after 10 s with its processes (HOST-2). */
async function versionOf($: EngineInterface, exe: string, pattern: RegExp, cwd: string): Promise<Probe> {
  let stream: HookStream<ProcessSpawnChunk, ProcessSpawnResult>;
  try { stream = $.process.spawn({ argv: [exe, "--version"], cwd }); } catch { return { problem: "could not be started" }; }
  let timer: Timer | undefined;
  const late = new Promise<"late">((done) => { timer = $.clock.after(VERSION_WAIT_MS, () => done("late")); });
  const read = (async (): Promise<Probe> => {
    let out = "";
    let ended: ProcessSpawnResult | undefined;
    try {
      for (;;) {
        const step = await stream.next();
        if (step.done) { ended = step.value; break; }
        if (step.value.stream === "stdout") out += step.value.text;
      }
    } catch { return { problem: "could not be read" }; }
    // A run that prints a supported version and then fails or is ended proves nothing.
    if (!ended || ended.code !== 0 || ended.signal) return { problem: `did not exit cleanly (${ended?.signal ?? (ended ? `exit code ${ended.code}` : "no exit result")})` };
    const found = pattern.exec(out.split(/\r?\n/).find((line) => line.trim()) ?? "");
    return found ? { version: [Number(found[1]), Number(found[2]), Number(found[3] ?? 0)] } : { problem: "did not print a version line" };
  })();
  const result = await Promise.race([read, late]);
  timer?.cancel();
  if (result === "late") void stream.return({ code: null, signal: null }).catch(() => {});
  return result;
}

const olderThan = (found: number[], least: number[]): boolean => {
  for (let i = 0; i < least.length; i++) if (found[i]! !== least[i]!) return found[i]! < least[i]!;
  return false;
};

/** A path as compared: forward slashes, no trailing slash, no `\\?\` prefix, and lower case where the file system ignores case (Windows, macOS; CH-1). */
const normal = (path: string): string => {
  const text = path.replace(/\\/g, "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? text.toLowerCase() : text;
};
const isAbsolute = (path: string): boolean => process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path) : path.startsWith("/");

/** Where a path really lands, with links, junctions and 8.3 names followed (`$.fs.stat` with `resolve`), or `undefined` when it leads nowhere (HOST-2, CH-1). */
async function realPathOf($: EngineInterface, path: string): Promise<string | undefined> {
  try {
    const real = (await $.fs.stat(path, { resolve: true })).realPath;
    return typeof real === "string" && real !== "" ? real : undefined;
  } catch { return undefined; }
}

/** Whether a real path is in a barred folder or under `.shadow` (snapshots); `barred` holds `normal` forms. */
const isBarred = (real: string, barred: string[]): boolean => {
  const here = normal(real);
  return /\/\.shadow(?:\/|$)/.test(here) || barred.some((root) => here === root || here.startsWith(`${root}/`));
};

/**
 * An executable by its absolute path on `PATH` alone, as CH-1 finds each CLI: never one in the folder, the repository, its worktrees or a snapshot,
 * and never through a relative or empty entry. The current folder is not searched on Windows, because only the listed entries are (HOST-2).
 * Each entry and the executable are compared by real path, so a link, a junction, an 8.3 name or another case cannot pass a barred one off as
 * eligible; an entry or executable that does not resolve is dropped. So is one under any checkout of the repository that `barred` cannot name
 * (`inCheckout`). The result is the real path of the executable, the one that was vetted.
 */
async function findOnPath($: EngineInterface, name: string, path: string, { folders: barred, common }: Barred): Promise<string | undefined> {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  for (const raw of path.split(process.platform === "win32" ? ";" : ":")) {
    const entry = raw.trim().replace(/^"(.*)"$/, "$1").replace(/[\\/]+$/, "");
    if (!entry || !isAbsolute(entry) || isBarred(entry, barred)) continue;
    const folder = await realPathOf($, entry);
    if (!folder || isBarred(folder, barred)) continue;
    const found = await realPathOf($, `${entry}${entry.includes("\\") ? "\\" : "/"}${file}`);
    if (!found || isBarred(found, barred)) continue;
    if (common && (await inCheckout($, entry, common) || await inCheckout($, folder, common) || await inCheckout($, parentOf(found), common))) continue;
    return found;
  }
  return undefined;
}

const parentOf = (path: string): string => path.replace(/[\\/][^\\/]*$/, "");

/** Whether `<checkout>/.git` leads into the repository whose common git folder is `common` (a `normal` real path). One that is there and cannot be followed counts. */
async function leadsTo($: EngineInterface, checkout: string, common: string): Promise<boolean> {
  let kind: string;
  try { kind = (await $.fs.stat(`${checkout}/.git`)).kind; } catch (error) { return !isMissing(error); }
  const named = kind === "directory" ? `${checkout}/.git` : await adminOf($, checkout);
  const real = named ? await realPathOf($, named) : undefined;
  return !real || normal(real) === common || normal(real).startsWith(`${common}/`);
}

/**
 * Whether a folder is in a checkout of this repository, or in the worktrees folder beside one, judged from the folder's side: each folder above it
 * is asked where its own `.git` leads. This finds a primary checkout that the common git folder keeps no record of, as with
 * `git init --separate-git-dir <elsewhere>/.git` (C9, reviews 35 and 45; C13).
 */
async function inCheckout($: EngineInterface, folder: string, common: string): Promise<boolean> {
  // Up to and including the drive root, `/` or a network share, which can be a checkout too.
  for (let dir = folder.replace(/\\/g, "/").replace(/\/+$/, "");; dir = parentOf(dir)) {
    if (await leadsTo($, dir, common)) return true;
    if (dir.endsWith("-worktrees") && await leadsTo($, dir.slice(0, -"-worktrees".length), common)) return true;
    if (parentOf(dir) === dir || /^\/\/[^/]+\/[^/]+$/.test(dir)) return false;
  }
}

/** Whether a host file call rejected because the path is not there. */
const isMissing = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === "ENOENT" || (code === undefined && /\bENOENT\b/.test(String(message)));
};

/** A barred folder's real path; `null` when it is not there (`stat` rejects `ENOENT`), `undefined` when it is there but cannot be resolved. */
async function rootIdentity($: EngineInterface, path: string): Promise<string | null | undefined> {
  let real: unknown;
  try { real = (await $.fs.stat(path, { resolve: true })).realPath; } catch (error) { return isMissing(error) ? null : undefined; }
  return typeof real === "string" && real !== "" ? real : undefined;
}

/** `path` taken from `base` as git takes a path in its own files (an absolute one stands alone), with `.` and `..` folded, in forward slashes. */
const joined = (base: string, path: string): string => {
  const own = path.trim();
  const text = (isAbsolute(own) || /^[\\/]{2}/.test(own) ? own : `${base}/${own}`).replace(/\\/g, "/");
  const lead = text.startsWith("//") ? "//" : text.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of text.slice(lead.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (parts.length && !/^[A-Za-z]:$/.test(parts[parts.length - 1]!)) parts.pop(); continue; }
    parts.push(part);
  }
  return lead + parts.join("/");
};

/** The first line of one of git's own files, after `prefix` (`gitdir: ` in a `.git` file), or `undefined` when it cannot be read or is empty. */
async function gitValue($: EngineInterface, path: string, prefix = ""): Promise<string | undefined> {
  try {
    const line = String(await $.fs.read(path)).split(/\r?\n/)[0] ?? "";
    return line.startsWith(prefix) && line.slice(prefix.length).trim() ? line.slice(prefix.length).trim() : undefined;
  } catch { return undefined; }
}

/** The admin folder a checkout's `.git` file names, read from `<checkout>/.git`; `null` when that checkout is gone, `undefined` when it names none. */
async function adminOf($: EngineInterface, checkout: string): Promise<string | null | undefined> {
  try { await $.fs.stat(`${checkout}/.git`); } catch (error) { return isMissing(error) ? null : undefined; }
  const own = await gitValue($, `${checkout}/.git`, "gitdir:");
  return own ? joined(checkout, own) : undefined;
}

/** Whether two paths land on the same real path; a path that leads nowhere matches nothing. */
async function sameReal($: EngineInterface, a: string, b: string): Promise<boolean> {
  const [x, y] = [await realPathOf($, a), await realPathOf($, b)];
  return !!x && !!y && normal(x) === normal(y);
}

/**
 * Whether the common git folder's config may move the primary checkout: `core.worktree` in `config` or `config.worktree`, or an included file
 * that could set it. One that cannot be read counts as moving it (C9, review 35).
 */
async function movable($: EngineInterface, common: string): Promise<boolean> {
  for (const name of ["config", "config.worktree"]) {
    let text: string;
    try { text = String(await $.fs.read(`${common}/${name}`)); } catch (error) { if (isMissing(error)) continue; return true; }
    if (/^\s*(?:worktree\s*=|\[\s*include)/im.test(text)) return true;
  }
  return false;
}

/**
 * A linked checkout's common git folder, when its registry agrees: `.git` names an admin folder directly in `<common>/worktrees`, whose
 * `commondir` leads to `<common>` and whose `gitdir` names this checkout back, and `<common>` is a folder named `.git` (C13). A common folder
 * under another name (a submodule's, a separated one's) is not verified, nor is an admin config that may move the work tree.
 */
async function linkedCommon($: EngineInterface, root: string): Promise<string | undefined> {
  const admin = await adminOf($, root);
  const shared = admin ? await gitValue($, `${admin}/commondir`) : undefined;
  if (!admin || !shared) return undefined;
  const common = joined(admin, shared);
  const back = await gitValue($, `${admin}/gitdir`);
  if (!/\/\.git$/.test(common) || !back || await movable($, admin)) return undefined;
  const agrees = await sameReal($, joined(admin, back), `${root}/.git`) && await sameReal($, parentOf(admin), `${common}/worktrees`);
  return agrees ? common : undefined;
}

/**
 * Every checkout of the repository that git's own files name, read before anything runs (HOST-2, CH-1; C9, reviews 21, 24, 35 and 45; C13): the
 * nearest checkout; from a linked one, the folder that holds the common `.git` folder; and each registered worktree
 * (`<common>/worktrees/<name>/gitdir`). Git keeps no record of the primary checkout, which a separated git folder can put elsewhere, so these
 * names alone do not bar it: `findOnPath` also asks each executable's own folders where their `.git` leads (`inCheckout`). A layout that cannot
 * be verified, or a config that may move the work tree, starts nothing. Each registered worktree whose checkout is there must name its own git
 * folder back; one whose checkout is gone is still barred.
 */
async function checkouts($: EngineInterface, root: string): Promise<{ folders: string[]; common?: string } | { refusal: string }> {
  const refusal = { refusal: `Shadow Army: the git worktrees of ${root} cannot be verified · nothing started` };
  const dotGit = `${root}/.git`;
  let kind: string;
  try { kind = (await $.fs.stat(dotGit)).kind; } catch (error) { return isMissing(error) ? { folders: [root] } : refusal; }
  const common = kind === "file" ? await linkedCommon($, root) : kind === "directory" ? joined(root, ".git") : undefined;
  const real = common ? await realPathOf($, common) : undefined;
  if (!common || !real || await movable($, common)) return refusal;
  const found = kind === "file" ? [root, parentOf(common)] : [root];
  // A linked checkout starts only when the registry itself lists it.
  let registered = kind !== "file";
  let names: string[] = [];
  try { names = (await $.fs.list(`${common}/worktrees`)).filter((entry) => entry.kind === "directory").map((entry) => entry.name); }
  catch (error) { if (!isMissing(error)) return refusal; }
  for (const name of names) {
    const entry = `${common}/worktrees/${name}`;
    const back = await gitValue($, `${entry}/gitdir`);
    if (!back) return refusal;
    const checkout = joined(entry, back).replace(/\/\.git$/, "");
    const named = await adminOf($, checkout);
    if (named === undefined || (named !== null && !await sameReal($, named, entry))) return refusal;
    registered ||= await sameReal($, `${checkout}/.git`, dotGit);
    found.push(checkout);
  }
  return registered ? { folders: found, common: normal(real) } : refusal;
}

/**
 * WSP-11's snapshot roots, outside the checkout and without a `.shadow` component (C10, reviews 21 and 24): the default `~/.shadow-army/snapshots`
 * and the folder `SHADOW_ARMY_SNAPSHOTS` names in the shell or in Claude Code's loaded settings. The host's precedence between the two is not
 * established, so both count. Without a home folder, or with a value that is not absolute, they cannot be known, and nothing starts.
 */
async function snapshotRoots($: EngineInterface, settings: Record<string, unknown>): Promise<string[] | { refusal: string }> {
  const home = process.platform === "win32" ? (await $.env.get("USERPROFILE")) || (await $.env.get("HOME")) : await $.env.get("HOME");
  if (!home || !isAbsolute(home)) return { refusal: "Shadow Army: the home folder, where snapshots go, is not known · nothing started" };
  const moved = [await $.env.get("SHADOW_ARMY_SNAPSHOTS"), settings.SHADOW_ARMY_SNAPSHOTS]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
  if (moved.some((root) => !isAbsolute(root))) return { refusal: "Shadow Army: SHADOW_ARMY_SNAPSHOTS is not an absolute path · nothing started" };
  return [joined(home, ".shadow-army/snapshots"), ...moved];
}

/** The barred folders in `normal` form, and the repository's common git folder when there is one. */
interface Barred { folders: string[]; common?: string }

/**
 * The barred folders as compared: the working folder, every checkout of the repository (C9), the worktrees folder beside each checkout and the
 * snapshot roots (C10), each in its own spelling and by its own real path, so a link or junction on any of them is followed (C1). The working
 * folder and the nearest checkout must resolve; another may be absent, but one that is there and does not resolve stops the start.
 */
async function barredFolders($: EngineInterface, cwd: string, root: string, settings: Record<string, unknown>): Promise<Barred | { refusal: string }> {
  const refusal = (path: string) => ({ refusal: `Shadow Army: ${path} does not resolve to a real path · nothing started` });
  const [cwdReal, rootReal] = [await rootIdentity($, cwd), await rootIdentity($, root)];
  if (typeof cwdReal !== "string") return refusal(cwd);
  if (typeof rootReal !== "string") return refusal(root);
  const [layout, snapshots] = [await checkouts($, root), await snapshotRoots($, settings)];
  if ("refusal" in layout) return layout;
  if (!Array.isArray(snapshots)) return snapshots;
  const folders = [cwd, cwdReal];
  const add = async (paths: Iterable<string>): Promise<string | undefined> => {
    for (const path of new Set(paths)) {
      const real = await rootIdentity($, path);
      if (real === undefined) return path;
      folders.push(path, ...(real === null ? [] : [real]));
    }
    return undefined;
  };
  const unresolved = await add([root, rootReal, ...layout.folders])
    ?? await add(folders.slice(2).map((checkout) => `${checkout.replace(/[\\/]+$/, "")}-worktrees`))
    ?? await add(snapshots);
  return unresolved === undefined ? { folders: [...new Set(folders.map(normal))], common: layout.common } : refusal(unresolved);
}

/** Node.js's and git's absolute paths, found before either is run (HOST-2), or the line to show when one is missing. */
async function resolveTools($: EngineInterface, cwd: string, settings: Record<string, unknown>): Promise<{ node: string; git: string } | { refusal: string }> {
  const path = (await $.env.get("PATH")) ?? (await $.env.get("Path")) ?? "";
  const barred = await barredFolders($, cwd, await repoRoot($, cwd), settings);
  if ("refusal" in barred) return barred;
  const node = await findOnPath($, "node", path, barred);
  if (!node) return { refusal: "Shadow Army needs Node.js 22.0 or later on PATH; none was found" };
  const git = await findOnPath($, "git", path, barred);
  if (!git) return { refusal: "Shadow Army needs git 2.34 or later on PATH; none was found" };
  return { node, git };
}

const listsLoopback = (value: string): boolean => value.split(",").some((entry) => ["127.0.0.1", "*"].includes(entry.trim()));

/**
 * The line to show when the shell's and the settings' proxy variables would send the army's fetch through a proxy.
 * Both sources are read once, and the host's precedence between them is not established (P-16 tried one at a time), so a proxy in either counts
 * and the bypass counts only when every `NO_PROXY` and `no_proxy` value in either lists the loopback address.
 */
async function proxyRefusal($: EngineInterface, merged: Record<string, unknown>): Promise<string | undefined> {
  // `$.env.get` takes names spelled as literals, so each is written out.
  const shell: Record<string, string | undefined> = {
    HTTPS_PROXY: await $.env.get("HTTPS_PROXY"), https_proxy: await $.env.get("https_proxy"),
    HTTP_PROXY: await $.env.get("HTTP_PROXY"), http_proxy: await $.env.get("http_proxy"),
    NO_PROXY: await $.env.get("NO_PROXY"), no_proxy: await $.env.get("no_proxy"),
  };
  const values = (name: string): string[] => [shell[name], merged[name]].filter((value): value is string => typeof value === "string" && value.trim() !== "");
  const bypass = NO_PROXY_VARIABLES.flatMap(values);
  if (bypass.length && bypass.every(listsLoopback)) return undefined;
  for (const name of PROXY_VARIABLES) {
    if (values(name).length) return `Shadow Army: ${name} would send the army's commands through a proxy · add 127.0.0.1 to NO_PROXY · nothing started`;
  }
  return undefined;
}

/** HOST-2's preflight: the line to show when the army must not start, or `undefined` to go on. */
async function preflight($: EngineInterface, cwd: string, tools: { node: string; git: string }, settings: Record<string, unknown>): Promise<string | undefined> {
  const host = String(await $.session.version());
  const hostParts = /(\d+)\.(\d+)\.(\d+)/.exec(host)?.slice(1).map(Number);
  if (!hostParts || olderThan(hostParts, MIN_HOST)) return `Shadow Army needs Claude Code 2.1.294 or later; this is ${host}`;
  for (const [tool, name, least, pattern] of [
    ["node", "Node.js", [22, 0], /^v(\d+)\.(\d+)\.(\d+)/], ["git", "git", [2, 34], /^git version (\d+)\.(\d+)(?:\.(\d+))?/],
  ] as const) {
    const exe = tools[tool];
    const found = await versionOf($, exe, pattern, cwd);
    if (found === "late") return `${tool} --version gave no answer in 10 s · Shadow Army needs ${name} ${least.join(".")} or later on PATH; none was found`;
    if ("problem" in found) return `Shadow Army needs ${name} ${least.join(".")} or later on PATH; ${exe} --version ${found.problem}`;
    if (olderThan(found.version, [...least])) return `Shadow Army needs ${name} ${least.join(".")} or later on PATH; found ${found.version.join(".")}`;
  }
  // P-16: Claude Code sends the mod's fetch through a proxy named in these variables, the loopback address too.
  return proxyRefusal($, settings);
}

/**
 * The post office gave no `ready` in 60 s. The relay is not killed: a kill would orphan its post office. Its client
 * gave up at 30 s and closes the post office, waiting for its process to exit, and reports that exit before it ends; only
 * that report is the observed shutdown (C5). Without it, or if the relay has not ended in 30 s more, every start is refused.
 */
async function stalled($: EngineInterface, runtime: Runtime): Promise<void> {
  const step = runtime.step;
  const said = runtime.diagnostic.trim().split(/\r?\n/).pop();
  // Closing first keeps the relay's own end from being reported as a second failure; retiring holds the next start back.
  runtime.closing = true;
  retiring.add(runtime);
  if (active === runtime) active = undefined;
  // Only the relay's report of its post office's exit counts as the shutdown; a relay that ends or breaks without it does not.
  const own = (runtime.relay ?? Promise.resolve()).then(() => "ended" as const, () => runtime.officeExit ? "ended" as const : "failed" as const);
  let timer: Timer | undefined;
  const bound = new Promise<"late">((done) => { timer = $.clock.after(CLEANUP_WAIT_MS, () => done("late")); });
  const ended = await (runtime.cleanup ??= Promise.race([own, bound]).finally(() => timer?.cancel()));
  const why = ended === "failed" ? unseen(runtime) ?? "failed before it could close its post office" : `has not ended in ${CLEANUP_WAIT_MS / 1000} s`;
  if (ended !== "ended") {
    const mine = unconfirmedEnd = heldBack(runtime, why);
    void own.then((how) => { if (how === "ended" && unconfirmedEnd === mine) unconfirmedEnd = undefined; });
  }
  const how = ended === "ended" ? `relay saw its post office exit (${ending(runtime.officeExit)})` : ended === "failed" ? `relay ${why}; the army won't start again` : `relay has not ended in ${CLEANUP_WAIT_MS / 1000} s; the army won't start again until it does`;
  const line = `post office did not report ready within 60 s · step: ${step}${said ? ` · its relay said: ${said}` : ""} · ${how}`;
  $.ui.log(sanitize(prefixed(safeText(line, runtime.credential))));
  fail($, runtime, line);
  runtime.lift();
}

async function ensure($: EngineInterface): Promise<Runtime> {
  const begun = ends;
  const ended = () => { if (ends !== begun) throw new Error("The army ended before the command could run"); };
  const session = await $.session.id();
  const cwd = await $.session.cwd();
  ended();
  // The army keeps the id it started with after /clear, /resume or /branch (HOST-2), so only another folder replaces it.
  if (active && active.cwd !== cwd) await release($, active);
  let runtime = active;
  if (!runtime || runtime.closing) {
    // The end hook only requests release. A later foreground command waits for the
    // old relay/helper to finish guard finalization and release the folder marker.
    await Promise.all([...retiring].map((old) => old.barrier));
    if (unconfirmedStop) throw new Error(unconfirmedStop.message);
    if (unconfirmedEnd) throw new Error(unconfirmedEnd);
    ended();
    // Another concurrent foreground call may have opened the army while we waited.
    if (active && !active.closing && active.cwd === cwd) {
      const shared = active;
      await shared.ready;
      if (shared.closing) throw new Error("Army session closed during startup");
      return shared;
    }
    let accept!: () => void;
    let reject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, failed) => { accept = resolve; reject = failed; });
    void ready.catch(() => {});
    let lift!: () => void;
    const barrier = new Promise<void>((done) => { lift = done; });
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    runtime = {
      session, cwd, credential: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
      closing: false, ready, accept, reject, diagnostic: "", uses: new Set(), barrier, lift,
      node: "", step: "checking Claude Code, Node.js, git and the proxy settings", reached: false,
    };
    active = runtime;
    const owned = runtime;
    // HOST-2: two uses at once share this one start and its refusal; `active` is set before the first wait.
    // `finished` also waits for the relay's end to be confirmed, so a restart never overlaps a start still being cleaned up.
    owned.finished = (async () => {
      // Both executables are found, by absolute path, before either is run; the relay then starts with this same Node.js.
      // Claude Code's loaded settings, read once per start: the snapshot roots (WSP-11, C10) and the proxy check (P-16) both use them.
      const settings = (await $.settings.read() as { env?: Record<string, unknown> } | undefined)?.env ?? {};
      const tools = await resolveTools($, cwd, settings);
      if ("refusal" in tools) throw new Error(tools.refusal);
      if (!checked) {
        const refusal = await preflight($, cwd, tools, settings);
        if (refusal) throw new Error(refusal);
        checked = true;
      }
      owned.node = tools.node;
      owned.deadline = $.clock.after(READY_WAIT_MS, () => { void stalled($, owned); });
      await (owned.relay = consume($, owned));
    })().catch((error) => fail($, owned, error instanceof Error ? error.message : error))
      .then(() => owned.cleanup)
      .finally(() => { retiring.delete(owned); owned.lift(); });
  }
  await runtime.ready;
  if (runtime.closing) throw new Error("The army ended before the command could run");
  return runtime;
}

interface Soldier { key: string; name: string; roles: string[]; supported: boolean }
/** The turn result the post office returns. The claim audit and the apply (B3, B4) put their outcome in `write`. */
type Delivery = Pick<TurnResult, "status" | "summary" | "error" | "write" | "refusal" | "logFailure">;

const POLICY_LINES = new Set(["policy", "soldier_policy", "policy_note"]);
const POLICY_LINE_MAX = 200;

/**
 * Review 272 C1 and C2: a policy start line as the transcript shows it: on one line, controls as placeholders (SEC-6) and at most 200 characters.
 * A path in parentheses (the policy file) gives way to its file name first, so the decision the line ends with stays; only then is it cut.
 * A copy of `boundPolicyLine` in `src/v2/cli.ts`: this file imports nothing from the CLI.
 */
function boundPolicyLine(message: string): string {
  let line = sanitize(message).replace(/\s+/g, " ").trim();
  if (line.length > POLICY_LINE_MAX) line = line.replace(/\((?:[A-Za-z]:|[\\/])[^()]*?[\\/]([^\\/()]+)\)/g, "(…/$1)");
  return line.length > POLICY_LINE_MAX ? `${line.slice(0, POLICY_LINE_MAX - 1)}…` : line;
}

/** SEC-6: every drawn text goes through M1b-9's placeholder function. */
const prefixed = (message: string): string => message.startsWith("Shadow Army") ? message : `Shadow Army: ${message}`;
function show(text: unknown): string {
  return sanitize(String(text));
}

/** SEC-6: every line this mod puts in the UI log is redacted and shown with placeholders, including relay diagnostics. */
function uiLog($: EngineInterface, text: string, credential = ""): void {
  $.ui.log(safeText(show(text), credential));
}

/**
 * `/send <soldier> --claim <path-or-glob> ... <brief>`. A claim with a space sits in double or single quotes
 * (`--claim "docs/Project Notes.md"`); the closing quote must be followed by a space or the end. The brief is
 * everything after the last claim, untouched. A missing or unclosed claim comes back as `error`, before any session opens.
 */
function parseSend(args: string): { name?: string; claims: string[]; brief: string; error?: string } {
  let rest = args.trim();
  const name = /^\S+/.exec(rest)?.[0];
  rest = rest.slice(name?.length ?? 0).trimStart();
  const claims: string[] = [];
  for (let flag; (flag = /^--claim(?=\s|$)\s*/.exec(rest));) {
    rest = rest.slice(flag[0].length);
    const quoted = /^["']/.test(rest);
    const match = quoted ? /^(["'])(.*?)\1(?=\s|$)\s*/.exec(rest) : /^()(\S+)\s*/.exec(rest);
    if (quoted && !match) return { name, claims, brief: rest, error: "a quoted --claim is not closed, or its closing quote is not followed by a space." };
    const claim = match?.[2]?.trim();
    if (!match || !claim || claim === "--claim") return { name, claims, brief: rest, error: "--claim needs a path or glob; put one with a space in quotes." };
    rest = rest.slice(match[0].length);
    claims.push(claim);
  }
  return { name, claims, brief: rest };
}

/** HOST-11's summary card: the soldier, at most five lines of summary, the session log, and what was applied or why not. */
export function card(soldier: Soldier, delivery: Delivery, log: string, credential: string): string {
  // At most five lines of anything the soldier or the office wrote (CRLF and lone CR count as line breaks).
  const five = (value: string | undefined) => value?.split(/\r\n|\r|\n/).slice(0, 5).join("\n");
  const text = five(delivery.summary) ?? "";
  const summary = text || "no summary";
  // M1-AC25: when the turn did not complete or the claim audit left no `write`, the error says why (a thrown audit leaves no other trace).
  const why = delivery.status !== "completed" || !delivery.write ? five(delivery.error?.message) : undefined;
  // With a write outcome the "Not applied" line gives the audit's reason, not the native error, so show the error then too.
  const error = why && (text || delivery.write) ? `\nError: ${why}` : "";
  const apply = delivery.write?.apply;
  // M1-AC27: a failed turn's error (a guard or audit failure names the path) is the reason even after partial text.
  // #94 C9: a failed rollback may leave the edits in the owner's folder, so the card warns and lists every path #101 names.
  const files = apply?.applied && apply.files.length ? `Applied: ${apply.files.map((file) => file.path).join(", ")}`
    : apply && !apply.applied && apply.left ? `Warning: your folder was NOT put back (${apply.reason}). These files may still carry the soldier's edits: ${apply.left.join(", ")}`
    : `Not applied: ${(apply && !apply.applied ? [apply.reason, ...apply.clashes].filter(Boolean).join(": ") : delivery.write?.reason) || why || "no change was applied"}`;
  const outside = delivery.write?.reverted ? delivery.write.outOfScope : [];
  const reverted = outside.length ? `
Reverted, outside its claims: ${outside.join(", ")}` : "";
  // #92 C6: the office failed after the apply (its log, an observer), so the session log may be incomplete.
  const warning = delivery.logFailure ? `\nWarning: ${five(delivery.logFailure)}` : "";
  return safeText(show(`Shadow Army · ${soldier.name} · ${delivery.status}${delivery.refusal ? " (refused)" : ""}\n${summary}${error}\nLog: ${log}\n${files}${warning}${reverted}`), credential);
}

/** The preflight runs before any relay reports its root, so it finds the repository root itself: the nearest folder up that holds `.git`. */
async function repoRoot($: EngineInterface, cwd: string): Promise<string> {
  let dir = cwd.replace(/[\/]+$/, "");
  for (;;) {
    if (await $.fs.exists(`${dir}/.git`)) return dir;
    const up = dir.replace(/[\/][^\/]*$/, "");
    if (!up || up === dir) return cwd;
    dir = up;
  }
}

/**
 * ARM-7: #140's trust answer. While a policy file is untrusted the post office answers `open` and `send` with it
 * instead of their result and starts nothing (#143); `trust` naming the card's identity with exactly its file hashes
 * accepts them (#143 C4), so an answer to a card that was replaced meanwhile is refused.
 */
/** What the folder's card ended with: `accepted`, or the line to return with nothing started. */
type CardOutcome = { accepted: true } | { accepted: false; reason: string; failed?: string };
/** One card the owner was shown, by identity; `settled` once its answer is in. */
type Card = { outcome: Promise<CardOutcome>; settled: boolean };
const TRUST_QUESTION = "Trust this folder's Shadow Army files?";
const TRUST_NOT_NOW = "Not now";
const TRUST_ACCEPT = "Trust these files";
const TRUST_WAIT = "the army waits for you to trust this folder's Shadow Army files";

/** The card's identity and rows when `result` is a trust answer, else `undefined`. A malformed answer throws: nothing is shown or accepted on a guess. */
function trustCard(result: unknown): { card: string; rows: TrustRow[] } | undefined {
  if (!result || typeof result !== "object" || !("trust" in result)) return undefined;
  const { card, rows } = ((result as { trust: unknown }).trust ?? {}) as { card?: unknown; rows?: unknown };
  if (typeof card !== "string" || !/^[\w-]{1,64}$/.test(card) || !Array.isArray(rows) || !rows.every(isTrustRow) || !rows.some((row) => row.kind === "file")) throw new Error(`the post office's trust answer is malformed; nothing was accepted and nothing started`);
  return { card, rows };
}

const cardKey = (rows: TrustRow[]) => rows.map((row) => row.kind === "file" ? `${row.name}:${row.hash}` : "").filter(Boolean).join();

/**
 * ARM-7's card, for the owner's own use: one notice row per row of the answer, then the question with `Not now` first.
 * Only the exact answer `Trust these files` accepts, and it sends exactly the file hashes shown. Not now, text typed
 * under Other, a dismissed or rejecting dialog, an army that ended meanwhile and a refused accept each start nothing.
 */
async function showCard($: EngineInterface, runtime: Runtime, { card, rows }: { card: string; rows: TrustRow[] }, refreshed: boolean): Promise<CardOutcome> {
  if (refreshed) $.ui.log("Shadow Army · trust · the files changed while the question was open; these are their new hashes");
  for (const row of rows) {
    if (row.kind === "file" && row.name === SOLDIER_POLICY) { for (const line of policyRowLines(row, (text) => text)) $.ui.log(show(`Shadow Army · trust · ${line}`)); continue; }
    $.ui.log(show(row.kind === "file" ? `Shadow Army · trust · ${row.state} · ${row.name}${row.soldier ? ` (${row.soldier})` : ""}${row.hash ? ` · ${row.hash.slice(0, 12)}` : ""}`
      : row.kind === "soldier" ? `Shadow Army · trust · soldier · ${[row.name, row.cli, row.model, row.autonomy].join(" · ")}`
      : `Shadow Army · trust · ${row.file} server · ${row.name} · ${row.target}`));
  }
  let answer: string;
  try { answer = await $.ui.ask(TRUST_QUESTION, { options: [TRUST_NOT_NOW, TRUST_ACCEPT], header: "Trust" }); }
  catch { return { accepted: false, reason: `Nothing started: ${TRUST_WAIT} (the dialog was dismissed or could not open).` }; }
  if (answer !== TRUST_ACCEPT) return { accepted: false, reason: `Nothing started: ${TRUST_WAIT}.` };
  if (runtime.closing) return { accepted: false, reason: "Nothing started: the army ended while the question was open; nothing was accepted." };
  const hashes = trustHashes(rows);
  let result: unknown;
  try { result = await post($, runtime, { action: "trust", card, hashes }); }
  catch (error) {
    // HOST-2: Claude Code refused the fetch and `post` retired the army; that is not a stale card, so nothing more is posted.
    if (runtime.closing) return { accepted: false, reason: show(`Nothing started: nothing was accepted, the army ended: ${safeText(error instanceof Error ? error.message : error, runtime.credential)}.`) };
    return { accepted: false, failed: cardKey(rows), reason: show(`Nothing started: nothing was accepted, ${safeText(error instanceof Error ? error.message : error, runtime.credential)}.`) }; }
  if ((result as { ok?: unknown } | null)?.ok !== true) return { accepted: false, reason: "Nothing started: the post office did not confirm the trust; nothing was accepted." };
  return { accepted: true };
}

/**
 * Posts `command` and answers any trust card it meets (ARM-7). One card per army: a use that meets an open card waits
 * on its answer instead of drawing a second one. When an accept is refused because a file changed while the question
 * was open, the command's new card, with the new hashes, is shown and asked again; the same card refused stops.
 */
async function gated($: EngineInterface, runtime: Runtime, command: Record<string, unknown>): Promise<{ value: unknown } | { held: string }> {
  let refused: { key: string; reason: string } | undefined;
  for (;;) {
    const open = runtime.card;
    if (open && !open.settled) {
      const outcome = await open.outcome;
      if (!outcome.accepted) return { held: outcome.reason };
    }
    // C9: Claude Code may retire the army at any step (HOST-2); nothing is posted after that, retries included.
    if (runtime.closing) throw new Error("The army ended before the command could run");
    // C3: the first card drawn while this request is in flight answers this use, even after a later card replaced it.
    const use: { met?: Card } = {};
    runtime.uses.add(use);
    let value: unknown;
    try { value = await post($, runtime, command); } finally { runtime.uses.delete(use); }
    const shown = trustCard(value);
    if (!shown) return { value };
    const { rows } = shown;
    if (use.met) {
      const outcome = await use.met.outcome;
      if (!outcome.accepted) return { held: outcome.reason };
      continue;
    }
    if (refused && refused.key === cardKey(rows)) return { held: refused.reason };
    const card: Card = { outcome: showCard($, runtime, shown, refused !== undefined), settled: false };
    card.outcome = card.outcome.finally(() => { card.settled = true; });
    runtime.card = card;
    for (const other of runtime.uses) other.met ??= card;
    const outcome = await card.outcome;
    if (outcome.accepted) { refused = undefined; continue; }
    if (outcome.failed === undefined) return { held: outcome.reason };
    refused = { key: outcome.failed, reason: outcome.reason };
  }
}

async function send($: EngineInterface, args: string): Promise<string> {
  const { name, claims, brief, error } = parseSend(args);
  if (name && error) return `Nothing sent: ${error}`;
  if (!name || !brief) return "Usage: /send <soldier> --claim <path-or-glob> <brief>";
  if (!claims.length) return "Nothing sent: /send needs at least one --claim <path-or-glob>, so the soldier's changes can be audited.";
  const runtime = await ensure($);
  // ARM-7: army answers with the trust card too while a policy file is untrusted.
  const army = await gated($, runtime, { action: "army" });
  if ("held" in army) return army.held;
  const soldiers = army.value as Soldier[];
  if (!Array.isArray(soldiers)) throw new Error("invalid army response");
  const soldier = soldiers.find((item) => item.key.toLowerCase() === name.toLowerCase() || item.name.toLowerCase() === name.toLowerCase());
  if (!soldier) return "Nothing sent: unknown soldier.";
  if (!soldier.supported || !soldier.roles.includes("build")) return show(`Nothing sent: ${soldier.name} is not a claude soldier with the build role.`);
  if (runtime.closing) throw new Error("The army ended before the send could run");
  // Stand-in (S-6, B1): WSP-11 lets only `sa live` open a session in M1, so `/send` still opens one here until M1b-28/29 settle it.
  // ARM-7: while a policy file is untrusted, open and send answer with the folder's trust card instead (#143).
  const opening = await gated($, runtime, { action: "open", soldier: soldier.key, claims });
  if ("held" in opening) return opening.held;
  const opened = opening.value as { session?: string };
  const sending = await gated($, runtime, { action: "send", soldier: soldier.key, text: brief, claims });
  if ("held" in sending) return sending.held;
  const delivery = sending.value as Delivery;
  return card(soldier, delivery, `${runtime.root}/.shadow/v2/logs/${opened.session ?? soldier.key}.jsonl`, runtime.credential);
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    // M1-AC9: a session that is not the owner's interactive one (a soldier's -p session) gets nothing from the mod.
    inert = e.isInteractive === false && !e.surface;
    if (inert) return next(e);
    await $.command.register({ name: "send", description: "Send one brief to a claude soldier and wait for its summary.", argumentHint: "<soldier> --claim <path-or-glob> <brief>", immediate: true });
    return next(e);
  });
  on("command.run", { command: "send" }, async ($, e, next) => {
    if (inert) return next(e);
    try { return { text: await send($, e.args) }; }
    catch (error) { return { text: show(prefixed(safeText(error instanceof Error ? error.message : error, active?.credential))) }; }
  }).catch((_$, _e, next) => ({ text: show(`Shadow Army: ${safeText(next.error.message)}`) }));
  on("session.end", async ($, e, next) => {
    const runtime = active;
    // /clear and /resume keep the army and its renewals; any other end stops renewing first, then releases with the reason (HOST-2).
    if (!inert && !KEEPS_ARMY.has(String(e.reason))) ends++;
    if (runtime && !inert && !KEEPS_ARMY.has(String(e.reason))) {
      try { await release($, runtime, typeof e.reason === "string" ? e.reason : undefined); }
      catch { /* Cancelled renewals let the independent lease expire if release cannot arrive. */ }
    }
    return next(e);
  });
};
