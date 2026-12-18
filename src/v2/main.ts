import { createInterface, type Interface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { processStartTime, startOfficeServer, type OfficeServer, type ServerOptions } from "./server.js";
import { eventWriter, outputTransport, watchStarter, type OutputTransport } from "./watch.js";
import { SHUTDOWN_EXIT, type ShutdownReason } from "./postOffice.js";
import { redact } from "./logs.js";
import { memoryProtection, readBootstrap } from "./credential.js";
import { assertSessionId, type LeaseOptions } from "./lease.js";

/** PO-7: the bootstrap names its launcher. `mod` must carry Claude's session id, or nothing starts; only `live` (`sa live`) runs with no lease. */
export function bootstrapLease(parsed: unknown): { lease?: LeaseOptions; live?: true; handoffHold?: true } {
  const value = parsed && typeof parsed === "object" ? parsed as { mode?: unknown; lease?: { session?: unknown }; handoffHold?: unknown } : {};
  // SES-4 (review 315 C1): only a `live` launcher that answers handoff cards (the War Table, interactive `sa live`) asks for the hold.
  if (value.handoffHold !== undefined && value.handoffHold !== true) throw new Error("post office refuses to start: handoffHold can only be true");
  if (value.mode === "live") {
    if (value.lease !== undefined) throw new Error("post office refuses to start: `sa live` has no lease");
    return value.handoffHold ? { live: true, handoffHold: true } : { live: true };
  }
  if (value.handoffHold) throw new Error("post office refuses to start: the mod has no handoff command to answer a held card");
  if (value.mode !== "mod") throw new Error("post office refuses to start: the bootstrap names no launcher");
  const session = value.lease?.session;
  try { assertSessionId(session); } catch { throw new Error("post office refuses to start: the mod gave no valid session id"); }
  return { lease: { session } };
}

/** Bootstrap is written once then closed, as the mod contract specifies. Shutdown is authenticated. */
export async function runPostOffice(settings: Partial<Omit<ServerOptions, "credential">> = {}, io: { stdin?: NodeJS.ReadableStream & { destroy(): void }; protect?: () => Promise<string>; watch?: typeof watchStarter; output?: () => OutputTransport } = {}): Promise<OfficeServer | undefined> {
  const stdin = io.stdin ?? process.stdin;
  // PO-3: stdin stays unread until memory protection is taken; the pipe holds a line written and closed meanwhile.
  let input: Interface | undefined;
  let office: OfficeServer | undefined;
  let watch: { stop(): void } | undefined;
  let credential = "";
  let ended = false;
  let errorsLost = false;
  let closing: Promise<void> | undefined;
  const diagnostic = (error: unknown) => {
    if (!errorsLost) process.stderr.write(`${JSON.stringify(redact({ error: String(error) }, [credential]))}\n`);
  };
  // PO-7: one shutdown path. A known reason is recorded with its time, and the exit code names it once every session closed.
  const stop = (reason?: ShutdownReason) => closing ??= (async () => {
    ended = true;
    if (reason) office?.office.shutdownStarted(reason);
    try {
      await office?.close();
      if (reason) process.exitCode = SHUTDOWN_EXIT[reason];
    } catch (error) {
      diagnostic(error);
      process.exitCode = 1;
    } finally {
      watch?.stop();
      input?.close();
      stdin.destroy();
      // The last events get 2 s; a reader that never takes them cannot keep the post office from exiting.
      await output.close();
    }
  })();
  // PO-7: fd 1 is written through a helper process, never process.stdout, whose pipe writes block on Windows.
  const output = (io.output ?? outputTransport)();
  // PO-7: a write that fails, as with EPIPE once Claude Code was killed, stops the writing only; the watch or the
  // lease starts the shutdown. The loss is logged once (before the office exists there is no log to write it to).
  const events = eventWriter(output.stream, {
    onLost: (error) => office?.office.logRecord({ type: "events_lost", reason: (error as NodeJS.ErrnoException).code ?? String(error) }),
    onBacklog: (full) => {
      office?.office.logRecord({ type: "events_backlog", full });
      // PO-7: a full backlog stops the soldiers' output through the post office; a drained one reads it on.
      office?.office.backlog(full);
    },
  });
  process.stderr.on("error", () => { errorsLost = true; });
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  try {
    // PO-3: protect memory first, then read the secret, which arrives on standard input only.
    const protection = await (io.protect ?? memoryProtection)();
    if (ended) return undefined;
    input = createInterface({ input: stdin, crlfDelay: Infinity });
    // readBootstrap checks the credential, lease and starter; the launcher mode (PO-7) is read from the same line, taken first.
    let bootLine = "";
    input.once("line", (text) => { bootLine = text; });
    const boot = await readBootstrap(input);
    credential = boot.credential;
    const launcher = settings.lease || settings.live ? {} : bootstrapLease(JSON.parse(bootLine));
    // #133 C2: the starter (Claude Code's pid from the bootstrap, else the parent) and its stamp are resolved once, and
    // that one identity goes to both the lock and the watch. A failed probe throws, so the start is refused, never
    // taken as an ended starter; only null, a pid confirmed gone, means it ended.
    const startTimeOf = settings.startTimeOf ?? processStartTime;
    const starter = settings.starter ?? boot.starter ?? process.ppid;
    const starterStartTime = await startTimeOf(starter);
    if (starterStartTime === null) throw new Error(`post office refuses to start: the process that started it (pid ${starter}) has ended`);
    const cwdIndex = process.argv.indexOf("--cwd");
    office = await startOfficeServer({ ...settings, ...launcher, starter, starterStartTime, startTimeOf, memoryProtection: settings.memoryProtection ?? protection, cwd: settings.cwd ?? (cwdIndex >= 0 ? process.argv[cwdIndex + 1] ?? "" : process.cwd()), credential,
      onEvent: (event) => events.write(`${JSON.stringify(event)}\n`),
      onShutdown: () => { void stop(); },
    });
    // PO-7: a backlog that filled while the office was starting had no office to tell; apply it now (a repeat does nothing).
    if (events.full) { office.office.logRecord({ type: "events_backlog", full: true }); office.office.backlog(true); }
    // PO-7's watch: the starter ends, or its pid now names another process, and the shutdown starts with that reason.
    if (!ended) watch = (io.watch ?? watchStarter)({ pid: starter, startTime: starterStartTime, startTimeOf, onEnded: () => { void stop("the process that started it ended"); } });
    if (ended) await office.close();
    else events.write(`${JSON.stringify({ type: "ready", data: { url: office.url, pid: process.pid } })}\n`);
    return office;
  } catch (error) {
    diagnostic(error instanceof Error ? error.message : error);
    process.exitCode = 1;
    await stop();
    return undefined;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runPostOffice();
