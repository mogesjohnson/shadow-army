import { createInterface, type Interface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startOfficeServer, type OfficeServer, type ServerOptions } from "./server.js";
import { redact } from "./logs.js";
import { memoryProtection, readBootstrap } from "./credential.js";
import { assertSessionId, type LeaseOptions } from "./lease.js";

/** PO-7: the bootstrap names its launcher. `mod` must carry Claude's session id, or nothing starts; only `live` (`sa live`) runs with no lease. */
export function bootstrapLease(parsed: unknown): { lease?: LeaseOptions; live?: true } {
  const value = parsed && typeof parsed === "object" ? parsed as { mode?: unknown; lease?: { session?: unknown } } : {};
  if (value.mode === "live") {
    if (value.lease !== undefined) throw new Error("post office refuses to start: `sa live` has no lease");
    return { live: true };
  }
  if (value.mode !== "mod") throw new Error("post office refuses to start: the bootstrap names no launcher");
  const session = value.lease?.session;
  try { assertSessionId(session); } catch { throw new Error("post office refuses to start: the mod gave no valid session id"); }
  return { lease: { session } };
}

/** Bootstrap is written once then closed, as the mod contract specifies. Shutdown is authenticated. */
export async function runPostOffice(settings: Partial<Omit<ServerOptions, "credential">> = {}, io: { stdin?: NodeJS.ReadableStream & { destroy(): void }; protect?: () => Promise<string> } = {}): Promise<OfficeServer | undefined> {
  const stdin = io.stdin ?? process.stdin;
  // PO-3: stdin stays unread until memory protection is taken; the pipe holds a line written and closed meanwhile.
  let input: Interface | undefined;
  let office: OfficeServer | undefined;
  let credential = "";
  let ended = false;
  let outputLost = false;
  let errorsLost = false;
  let closing: Promise<void> | undefined;
  const diagnostic = (error: unknown) => {
    if (!errorsLost) process.stderr.write(`${JSON.stringify(redact({ error: String(error) }, [credential]))}\n`);
  };
  const stop = () => closing ??= (async () => {
    ended = true;
    try { await office?.close(); } catch (error) {
      diagnostic(error);
      process.exitCode = 1;
    } finally {
      clearInterval(watch);
      input?.close();
      stdin.destroy();
    }
  })();
  // A dead caller may close these pipes before the parent watcher runs. Finish teardown and
  // persist guards/logs rather than letting an unhandled EPIPE abandon the folder lock.
  process.stdout.on("error", () => { outputLost = true; void stop(); });
  process.stderr.on("error", () => { errorsLost = true; void stop(); });
  // The mod closes bootstrap stdin immediately, so EOF cannot mean its session has ended.
  // An abruptly lost launcher is detected separately; normal session end issues shutdown.
  const launcher = process.ppid;
  const watch = setInterval(() => {
    try { process.kill(launcher, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") void stop();
    }
  }, 1_000);
  watch.unref();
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
    const cwdIndex = process.argv.indexOf("--cwd");
    office = await startOfficeServer({ ...settings, ...launcher, starter: settings.starter ?? boot.starter, memoryProtection: settings.memoryProtection ?? protection, cwd: settings.cwd ?? (cwdIndex >= 0 ? process.argv[cwdIndex + 1] ?? "" : process.cwd()), credential,
      onEvent: (event) => { if (!outputLost) process.stdout.write(`${JSON.stringify(event)}\n`); },
      onShutdown: () => { void stop(); },
    });
    if (ended) await office.close();
    else if (!outputLost) process.stdout.write(`${JSON.stringify({ type: "ready", data: { url: office.url, pid: process.pid } })}\n`);
    return office;
  } catch (error) {
    diagnostic(error instanceof Error ? error.message : error);
    process.exitCode = 1;
    await stop();
    return undefined;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runPostOffice();
