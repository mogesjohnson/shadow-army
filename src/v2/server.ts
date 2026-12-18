import { timingSafeEqual } from "node:crypto";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { execFile } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { PostOffice, TrustNeeded, type HandoffChoice, type LeaseEndReason, type OfficeOptions } from "./postOffice.js";
import type { TurnResult } from "./channel.js";
import { redact } from "./logs.js";
import { assertSessionId, SessionLease, type LeaseClock, type LeaseOptions } from "./lease.js";
import { acquireLock, lockMessages, type HeldLock, type StartTimeOf } from "./lock.js";
import { assertLoopback, bindLoopback } from "./bind.js";
import { RefusalReporter, type After } from "./credential.js";

export interface OfficeServer { url: string; office: PostOffice; close(): Promise<void>; }
/** Exactly one launcher (PO-7): the mod gives `lease` with Claude's session id; `sa live` gives `live: true` and has no lease. */
export interface ServerOptions extends OfficeOptions {
  host?: string; port?: number; onShutdown?: () => void; lease?: LeaseOptions; live?: boolean; leaseClock?: LeaseClock;
  /** The creation stamp of a process, for PO-1's lock. Defaults to the system's own (see processStartTime). */
  startTimeOf?: StartTimeOf;
  /** Appends one record to the post office's log. Defaults to the office's own writer on post-office.jsonl, so the log has one writer. */
  log?: (record: Record<string, unknown>) => void | Promise<void>;
  /** The `memory protection:` line (PO-3), taken by the caller before it read the secret; logged first. */
  memoryProtection?: string;
  /** Schedules the refusal reports' minute; tests pass a fake monotonic clock. */
  refusalTimer?: After;
  /** Claude Code's own pid, from the bootstrap's `starter`, so a relay reloaded under it is the same starter. Defaults to the parent. */
  starter?: number;
  /** The starter's creation stamp, resolved once by the caller, so the lock and PO-7's watch name one process (#133 C2). */
  starterStartTime?: string;
}

/** PO-7: a release carries `session.end`'s reason, so the shutdown tells the owner's logout from Claude Code ending. */
function releaseReason(reason: unknown): LeaseEndReason {
  if (reason !== undefined && (typeof reason !== "string" || !/^[a-z_]{1,64}$/.test(reason))) throw new Error("release reason must be a session.end reason");
  return reason === "logout" ? "the owner logged out" : "Claude Code ended";
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("command exceeds 1 MiB");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("command must be an object");
  return value as Record<string, unknown>;
}

const run = promisify(execFile);

/**
 * PO-1's creation stamp: field 22 of /proc/<pid>/stat on Linux. STOP-GAP on win32 and darwin until
 * M1b-17's script (GetProcessTimes) and M1b-1's helper (proc_pidinfo) exist: PowerShell's StartTime in FILETIME
 * units, and `ps` on darwin (not tested, there is no Mac). Null only when the system confirms no process has
 * the pid; a lookup that fails for a live or unknown pid throws, so the lock refuses rather than replace a holder.
 */
export const processStartTime: StartTimeOf = (pid) => startTimeFrom(pid, async () => {
  if (process.platform === "linux") {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  }
  const { stdout } = process.platform === "win32"
    ? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], { windowsHide: true })
    : await run("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } });
  return stdout.trim();
});

/** A stamp from `lookup`; when it fails, null only if `isGone` confirms the pid has no process, otherwise an error. */
export async function startTimeFrom(pid: number, lookup: () => Promise<string | undefined>, isGone: (pid: number) => boolean = gone): Promise<string | null> {
  const stamp = await lookup().catch(() => undefined);
  if (stamp) return stamp;
  if (isGone(pid)) return null;
  throw new Error(`the start time of pid ${pid} is unavailable`);
}

/** True only when the system confirms no process has the pid: signal 0 fails with ESRCH (EPERM means it exists). */
export function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/**
 * M1a's marker, `.shadow/v2/post-office.lock` (`{pid}`, created exclusively). A running M1a build takes only that
 * file, so this build takes it too, after PO-1's lock: a start of either build is refused while the other runs.
 * Only PO-1's holder touches it, so it replaces a marker whose pid is confirmed gone; a live or unknown pid refuses.
 * Retire it once no M1a build can start in a folder (the mod ships only M1b's post office).
 */
async function takeLegacyMarker(root: string): Promise<() => Promise<void>> {
  const path = join(root, ".shadow", "v2", "post-office.lock");
  const record = JSON.stringify({ pid: process.pid });
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(path, record, { flag: "wx", mode: 0o600 });
      return async () => { if (await readFile(path, "utf8").catch(() => "") === record) await unlink(path); };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const text = await readFile(path, "utf8").catch(() => "");
      let pid: unknown;
      try { pid = (JSON.parse(text) as { pid?: unknown }).pid; } catch { /* unreadable: refused below */ }
      if (attempt === 0 && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && gone(pid)) { await unlink(path).catch(() => undefined); continue; }
      throw new Error(`the army is already running in this folder (an older post office, ${text.trim() || "empty marker"}); close it, or remove .shadow/v2/post-office.lock after checking that pid`);
    }
  }
}

/** ARM-7: a use refused for trust answers with the card (its identity and rows) instead of an error; any other error stays one. */
function trustAnswer(error: unknown): unknown {
  if (error instanceof TrustNeeded) return error.answer;
  throw error;
}

/** `/send --claim` arrives as `claims`: a nonempty list of non-empty path patterns, or nothing. */
function turnOptions(claims: unknown): { claims?: string[] } {
  if (claims === undefined) return {};
  // An explicit empty list is refused, never read as "no claims", which would reuse a writer's claims.
  if (!Array.isArray(claims) || !claims.length || claims.some((c) => typeof c !== "string" || !c.trim())) throw new Error("claims must be a nonempty list of non-empty path patterns");
  return { claims: claims as string[] };
}

/** SES-4: the owner's choice on a handoff card; the office refuses one the card does not offer, with its reason. */
async function handoffChoice(office: PostOffice, key: string, choice: unknown, summary: unknown): Promise<unknown> {
  switch (choice as HandoffChoice) {
    case "accept": return office.acceptHandoff(key);
    case "edit":
      if (typeof summary !== "string") throw new Error("an edit requires the summary text");
      return office.editHandoff(key, summary);
    case "retry": office.retryHandoff(key); return { ok: true };
    case "keep going": office.keepGoing(key); return { ok: true };
    default: throw new Error("unknown handoff choice: choose accept, edit, retry or keep going");
  }
}

/**
 * The `send` result: the turn, plus the fields the mod's summary card reads at the top level
 * (`Delivery` in `plugins/shadow-army/hooks/register.ts`). `write` keeps the full audit for other callers.
 */
export type SendResponse = TurnResult & {
  /** Paths now uncommitted in the owner's folder. Absent when nothing was applied. */
  applied?: string[];
  /** Paths the soldier changed outside its claims, which the audit reverted. Absent when none. */
  reverted?: string[];
  /** Why a write turn applied nothing. */
  reason?: string;
};

export function sendResponse(result: TurnResult): SendResponse {
  const write = result.write;
  if (!write) return result;
  const apply = write.apply;
  return {
    ...result,
    ...(apply?.applied ? { applied: apply.files.map((file) => file.path) } : { reason: apply?.reason ?? write.reason ?? "no change was applied" }),
    ...(write.outOfScope.length ? { reverted: write.outOfScope } : {}),
  };
}

export async function startOfficeServer(options: ServerOptions): Promise<OfficeServer> {
  // PO-2: refused before any office or lock exists. `host` only exists so a test can prove the refusal.
  if (options.host !== undefined) assertLoopback(options.host);
  if (!!options.lease === !!options.live) throw new Error("post office refuses to start: it needs the mod's session lease or `sa live`, exactly one");
  if (options.lease) assertSessionId(options.lease.session);
  // PO-1: the office before its recovery, so a caller that loses the folder lock below touches nothing an earlier post office left.
  // SES-4 (review 315 C1, 319 C2): the hold stays off unless the caller turns it on. Only a caller that can answer a card asks
  // for it: the War Table and interactive `sa live` (`/handoff`). The mod and a single-task `sa live` cannot, so a held send there would wait forever.
  const office = await PostOffice.prepare(options);
  // The office's own writer by default, so there is one writer on post-office.jsonl; `options.log` replaces it.
  const log = (record: Record<string, unknown>) => { void Promise.resolve(options.log ? options.log(record) : office.logRecord(record)).catch(() => {}); };
  const refusals = new RefusalReporter((count, first) => {
    // The first refusal is the office's own full event and log line; later ones are counts since the last report.
    if (first) office.refused();
    else log({ type: "command_refused", data: { reason: "wrong or missing Monarch credential", count, since: "the last report" } });
  }, options.refusalTimer);
  let held: HeldLock | undefined;
  let legacy: (() => Promise<void>) | undefined;
  // PO-1: no command runs until the lock, the M1a marker and the lease are held.
  let ready = false;
  let server: Server | undefined;
  let lease: SessionLease | undefined;
  let api: OfficeServer | undefined;
  const requestShutdown = () => {
    lease?.dispose();
    if (options.onShutdown) options.onShutdown();
    else void api?.close().catch(() => {});
  };
  try {
    if (options.memoryProtection) log({ type: "memory_protection", line: options.memoryProtection });
    const credential = Buffer.from(options.credential, "hex");
    server = createServer((request, response) => {
      void (async () => {
        response.setHeader("Content-Type", "application/json");
        response.setHeader("Cache-Control", "no-store");
        const presented = request.headers.authorization;
        const match = typeof presented === "string" ? /^Bearer ([a-f0-9]{64})$/i.exec(presented) : null;
        if (!match || !timingSafeEqual(credential, Buffer.from(match[1]!, "hex"))) {
          refusals.refuse();
          response.writeHead(401); response.end(JSON.stringify({ error: "wrong or missing Monarch credential" }));
          request.resume();
          return;
        }
        if (!ready) {
          response.writeHead(503); response.end(JSON.stringify({ error: "post office is starting" }));
          request.resume(); return;
        }
        if (request.method !== "POST" || request.url !== "/command") {
          response.writeHead(404); response.end(JSON.stringify({ error: "command endpoint only; events are sent over stdout" }));
          request.resume(); return;
        }
        try {
          const command = await body(request);
          // A renewal or release after the end is refused, and logged, by the lease itself.
          if (command.action !== "renew" && command.action !== "release") lease?.assertActive();
          const key = typeof command.soldier === "string" ? command.soldier : "";
          let value: unknown;
          switch (command.action) {
            case "renew":
              if (!lease) throw new Error("post office has no mod session lease");
              value = lease.renew(command.session); break;
            case "release":
              if (!lease) throw new Error("post office has no mod session lease");
              const ended = releaseReason(command.reason);
              lease.release(command.session);
              office.leaseEnded(lease.session, ended);
              value = { ok: true }; break;
            // ARM-7: while a policy file is untrusted, army, open and send start nothing and answer with the trust card.
            case "army": value = await office.armyTrusted().catch(trustAnswer); break;
            case "open": value = await office.open(key, turnOptions(command.claims)).catch(trustAnswer); break;
            case "trust": value = await office.trust(command.card, command.hashes); break;
            case "send": {
              if (typeof command.text !== "string") throw new Error("send requires text");
              const options = turnOptions(command.claims);
              // #94 C10: role and use are the office's own state for the session it holds, never what a request asked for.
              // The mod opens without claims, then sends with them. A read-only session no turn has used
              // yet is replaced by the claimed writer session before this send; a used one stays and refuses.
              const held = office.held(key);
              if (options.claims && held && !held.used && !held.writer) await office.closeSession(key, held.session);
              // `exact`: the office checks the claims against the session it selects, so an overlapping request cannot skip them.
              const sent = await office.send(key, command.text, { ...options, exact: true }).catch(trustAnswer);
              value = sent instanceof Object && "trust" in sent ? sent : sendResponse(sent as Awaited<ReturnType<PostOffice["send"]>>);
              break;
            }
            case "interrupt": await office.interrupt(key); value = { ok: true }; break;
            case "approval":
              if (typeof command.requestId !== "string") throw new Error("approval requires requestId");
              await office.approval(key, command.requestId, command.response); value = { ok: true }; break;
            case "close": await office.closeSession(key); value = { ok: true }; break;
            // SES-4: the pane reads the soldier's open card (null when none) and makes the owner's choice through the office's own handoff calls.
            case "handoff": value = office.handoff(key) ?? null; break;
            case "handoff_choice": value = await handoffChoice(office, key, command.choice, command.summary); break;
            case "shutdown": value = { ok: true }; break;
            default: throw new Error("unknown post office command");
          }
          response.end(JSON.stringify(redact({ result: value }, [options.credential])));
          if (command.action === "shutdown" || command.action === "release") requestShutdown();
        } catch (error) {
          response.writeHead(400); response.end(JSON.stringify(redact({ error: error instanceof Error ? error.message : String(error) }, [options.credential])));
        }
      })().catch(() => { response.destroy(); });
    });
    // This bounds receipt of a command body, not the provider's response time.
    server.requestTimeout = 30_000;
    server.headersTimeout = 30_000;
    // PO-2: the loopback address only. The lock records the port, so the bind comes first; a refused lock closes it again.
    const address = await bindLoopback(server, options.port ?? 0, options.host);
    // PO-1: the lock names this process and the one that started it (PO-7's watch), by creation stamp.
    const startTimeOf = options.startTimeOf ?? processStartTime;
    const starter = options.starter ?? process.ppid;
    const notWritten = (error: unknown): never => { throw new Error(lockMessages.notWritten(error instanceof Error ? error.message : String(error))); };
    const [startTime, starterTime] = await Promise.all([startTimeOf(process.pid), options.starterStartTime ?? startTimeOf(starter)]).catch(notWritten);
    if (startTime === null || starterTime === null) throw new Error(lockMessages.notWritten(`no start time for pid ${startTime === null ? process.pid : starter}`));
    const taken = await acquireLock(join(office.root, ".shadow", "v2", "lock"), { pid: process.pid, startTime, port: address.port, starter: { pid: starter, startTime: starterTime } }, startTimeOf).catch(notWritten);
    if (!taken.ok) throw new Error(taken.message);
    held = taken.lock;
    legacy = await takeLegacyMarker(office.root);
    if (taken.replaced) log({ type: "lock", line: taken.replaced.logLine });
    let closing: Promise<void> | undefined;
    const bound = server;
    const host = address.family === "IPv6" ? "[::1]" : address.address;
    api = { office, url: `http://${host}:${address.port}`, close() {
      return closing ??= (async () => {
        lease?.dispose();
        refusals.stop();
        const stopped = new Promise<void>((resolve, reject) => bound.close((error) => error ? reject(error) : resolve()));
        try {
          await office.close();
        } finally {
          // A caller holding an incomplete/rejected request cannot pin shutdown or the folder lock.
          bound.closeAllConnections();
          // An uncertain containment close must retain the folder marker. A fresh caller
          // cannot launch another writer until the owner has checked the previous session.
          await stopped;
        }
        await legacy!();
        await held!.release();
      })();
    } };
    // `sa live`'s post office has no lease, and renew and release are refused.
    if (options.lease) lease = new SessionLease(options.lease, () => {
      office.leaseEnded(lease!.session, "no renewal from the mod for 30 s");
      requestShutdown();
    }, options.leaseClock, (record) => office.leaseRecord(record));
    ready = true;
    // PO-1: the lock holder runs the one recovery once it is ready; opens wait for it, and a failed one is tried again there.
    void office.recover().catch(() => {});
    return api;
  } catch (error) {
    lease?.dispose();
    server?.close();
    refusals.stop();
    await office.close();
    await legacy?.();
    await held?.release();
    throw error;
  }
}
