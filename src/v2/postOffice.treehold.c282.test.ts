// Review 282 on PO-8's process-tree hold: an incomplete listing (C1), PO-10's stop budget (C2), a process the stop could not
// end (C3) and a declared language server (C4). A fake channel with a fake tree and fake process operations; no real CLI runs
// and no real process is ended.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CANNOT_LIST, servesAs, type ChannelEvent, type ChannelOptions, type NativeChannel, type SessionService } from "./channel.js";
import type { EndResult, SweepOps } from "./contain/sweep.js";
import { parseTreeLine, treesDir, type Identity } from "./contain/trees.js";
import { credential, roster, until } from "./fixture-main.testutil.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";

useOfficeHooks();

const CHILD = { pid: 900, startTime: 90 }, OTHER = { pid: 901, startTime: 91 }, SERVER = { pid: 950, startTime: 95 }, HELPER = { pid: 951, startTime: 96 };
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** The pids of the processes the office's tree records name. */
const recorded = (dir: string): number[] => readdirSync(treesDir(dir)).flatMap((file) => readFileSync(join(treesDir(dir), file), "utf8").split("\n"))
  .map(parseTreeLine).flatMap((line) => line?.kind === "process" ? [line.pid] : []);

interface Fake {
  tree: Identity[];
  /** How many listings in a row come back incomplete. */
  fail: number;
  /** The platform's driver cannot list at all (review 296 C1). */
  cannot?: boolean;
  onTurn?: (turn: number, emit: (event: ChannelEvent) => void) => void;
  /** What the CLI reports when it is asked to stop; `closed`: it reports its close, as a real CLI does. */
  onInterrupt?: (emit: (event: ChannelEvent) => void) => void;
  closed?: boolean;
  services?: SessionService[];
  /** `hang`: each end waits until its signal aborts, as a busy host's helper call would. */
  end?: "ended" | "declined" | "hang";
  commands?: Record<number, string>;
  /** The CLI never started: each listing says so, and a send fails with the launch error (review 298 C2). */
  unstarted?: boolean;
  /** Each listing takes this long. */
  listMs?: number;
  /** The hold's poll, 5 ms by default (review 314 C2). */
  pollMs?: number;
  /** The next listing after a stop comes back only once the stop's budget has run out and `lateGate` opens, with this process in it (review 296 C2). */
  late?: Identity;
  lateGate?: Promise<void>;
  /** Called as s ends a process, before the end's own result. */
  onEnd?: () => void;
  /** Each close's teardown waits for this (review 310 C1). */
  closeGate?: Promise<void>;
  /** Each command-line read waits until its signal aborts (10 s with none), as a busy host's PowerShell would (review 309 C2). */
  hangRead?: boolean;
  /** A probe of this pid waits until its signal aborts (10 s with none), then can't tell (review 312 C1). */
  hangProbe?: number;
}

/** Waits until `signal` aborts, or `ms` with none; true once it aborted. */
const hang = (signal: AbortSignal | undefined, ms = 10_000): Promise<boolean> => new Promise((done) => {
  const timer = setTimeout(() => done(false), ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); done(true); }, { once: true });
});

async function office(fake: Fake) {
  const repo = makeRepo(); repos.push(repo);
  const events: OfficeEvent[] = [], signals: (AbortSignal | undefined)[] = [], reads: (AbortSignal | undefined)[] = [], probes: (AbortSignal | undefined)[] = [];
  let sends = 0, closes = 0, turns = 0, lists = 0;
  const ops: SweepOps = { platform: "linux", trust: null, wait: async () => {}, now: () => 0,
    commandOf: async (pid, signal) => {
      reads.push(signal);
      if (fake.hangRead) { await hang(signal); return undefined; }
      return fake.commands?.[pid] ?? `fake ${pid}`;
    },
    probe: async (pid, signal) => {
      if (pid === fake.hangProbe) { probes.push(signal); await hang(signal); return "unknown"; }
      return pid === process.pid ? 1 : fake.tree.find((one) => one.pid === pid)?.startTime ?? "absent";
    },
    endIdentity: async (target, _tree, signal): Promise<EndResult> => {
      signals.push(signal);
      fake.onEnd?.();
      if (fake.end === "hang") return new Promise((done) => signal?.addEventListener("abort", () => done("declined"), { once: true }));
      if (fake.end === "declined") return "declined";
      fake.tree.splice(0, fake.tree.length, ...fake.tree.filter((one) => one.pid !== target.pid));
      return "ended";
    } };
  const channel = (options: ChannelOptions): NativeChannel => ({
    guardian: { pid: 600, startTime: 6 },
    async started() {},
    ...(fake.services ? { services: async () => fake.services! } : {}),
    async list() {
      lists++;
      if (fake.listMs) await wait(fake.listMs);
      if (fake.unstarted) return { status: "incomplete", reason: "the codex process did not start", lastVerified: [] };
      const late = fake.late, budget = signals.at(-1);
      if (late && budget) {
        fake.late = undefined;
        if (!budget.aborted) await new Promise((done) => budget.addEventListener("abort", done, { once: true }));
        await (fake.lateGate ?? wait(20));
        return { status: "listed", processes: [...fake.tree, late] };
      }
      if (fake.cannot) return { status: "incomplete", reason: CANNOT_LIST, lastVerified: [] };
      if (fake.fail > 0) { fake.fail--; return { status: "incomplete", reason: "the supervisor timed out", lastVerified: [...fake.tree] }; }
      return { status: "listed", processes: [...fake.tree] };
    },
    async send(text) {
      sends++;
      if (fake.unstarted) return { status: "failed", text: "", refusal: false, error: { kind: "transport", message: "spawn codex ENOENT" } };
      fake.onTurn?.(++turns, options.onEvent); return { status: "completed", text, refusal: false }; },
    async interrupt() { fake.onInterrupt?.(options.onEvent); }, async respondApproval() {},
    async close() { closes++; await fake.closeGate; fake.tree.splice(0); if (fake.closed) options.onEvent({ type: "closed", data: {} }); },
  });
  const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: ops, backgroundPollMs: fake.pollMs ?? 5, treeNoticeMs: 600_000, restartDelaysMs: [0, 0, 0],
    onEvent: (event) => events.push(event), channelFactory: channel });
  offices.push(made);
  const of = (type: string) => events.filter((event) => event.type === type).map((event) => event.data as Record<string, any>);
  return { made, repo, of, signals, reads, probes, sent: () => sends, closed: () => closes, lists: () => lists };
}

describe("review 282: PO-8's process-tree hold", () => {
  it("C1: tries a transient incomplete start listing again, and sends nothing when it never completes", async () => {
    const fake: Fake = { tree: [], fail: 1 };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(CHILD); };
    const { made, sent, of } = await office(fake);
    await made.open("scout");
    // Review 296 C1: the session's first turn too; the child it starts is its work, and the turn is held for it.
    let done = false;
    const first = made.send("scout", "one").finally(() => { done = true; });
    await until(() => of("background_work").length > 0);
    expect(of("background_work")[0]).toMatchObject({ processes: [CHILD] });
    await wait(40);
    expect(done).toBe(false);
    fake.tree.splice(0);
    expect((await first).status).toBe("completed");
    fake.fail = Infinity;
    const result = await made.send("scout", "two");
    expect([result.status, sent()]).toEqual(["interrupted", 1]);
    expect(result.error?.message).toMatch(/could not be listed before the turn.*nothing was sent/);
  });

  it("C1 (review 296): sends nothing on a session's first turn when its start listing never completes", async () => {
    const fake: Fake = { tree: [], fail: Infinity };
    const { made, sent } = await office(fake);
    await made.open("scout");
    const result = await made.send("scout", "one");
    expect([result.status, sent()]).toEqual(["interrupted", 0]);
    expect(result.error?.message).toMatch(/could not be listed before the turn.*nothing was sent/);
  });

  it("C1 (review 296): a driver that cannot list sends each turn without a process hold, and lists once a turn end", async () => {
    const fake: Fake = { tree: [], fail: 0, cannot: true };
    fake.onTurn = () => fake.tree.push(CHILD);
    const { made, sent, lists } = await office(fake);
    await made.open("scout");
    const before = lists();
    expect((await made.send("scout", "one")).status).toBe("completed");
    expect((await made.send("scout", "two")).status).toBe("completed");
    expect([sent(), lists() - before]).toEqual([2, 4]);
  });

  it("C1: tries a transient incomplete end listing again under the guard, and holds the turn for the child it then finds", async () => {
    const fake: Fake = { tree: [], fail: 0 };
    fake.onTurn = () => { fake.tree.push(CHILD); fake.fail = 1; };
    const { made, of } = await office(fake);
    await made.open("scout");
    let done = false;
    const run = made.send("scout", "build").finally(() => { done = true; });
    await until(() => of("background_work").length > 0);
    expect(of("background_work")[0]).toMatchObject({ processes: [CHILD] });
    await wait(40);
    expect(done).toBe(false);
    fake.tree.splice(0);
    expect((await run).status).toBe("completed");
  });

  it("C1: with no complete end listing, interrupts the turn through containment's recovery and takes no other turn", async () => {
    const fake: Fake = { tree: [], fail: 0 };
    fake.onTurn = (turn) => { if (turn === 1) { fake.tree.push(CHILD); fake.fail = Infinity; } };
    const { made, of, closed } = await office(fake);
    await made.open("scout");
    const result = await made.send("scout", "build");
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/could not be listed after the turn.*the session was closed to end them/);
    expect(of("containment_turn")).toHaveLength(1);
    expect(closed()).toBeGreaterThan(0);
    await expect(made.send("scout", "next")).rejects.toThrow(/down/);
    // A reconnect starts the CLI again once no process the tree record names still runs (PO-15).
    fake.fail = 0;
    await made.open("scout");
    expect((await made.send("scout", "next")).status).toBe("completed");
  });

  it("C2, C3: s's ends and listing share PO-10's 10 s, each identity left is named, and the session takes no other turn", async () => {
    const fake: Fake = { tree: [], fail: 0, end: "hang" };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(CHILD, OTHER); };
    const { made, of, signals } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    const asked = performance.now();
    await made.interrupt("scout");
    const result = await run;
    expect(performance.now() - asked).toBeLessThan(14_000);
    expect(result.error?.message).toMatch(/2 processes it started could not be ended \(pid 900, 901\), so the session was closed to end them/);
    expect(of("containment_turn")).toHaveLength(1);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    expect(of("down").at(-1)).toMatchObject({ processes: [CHILD, OTHER] });
    // C3: the processes stay the stopped turn's: no other turn starts beside them, and a reconnect ends the CLI's tree first.
    await expect(made.send("scout", "next")).rejects.toThrow(/down/);
    await made.open("scout");
    expect(fake.tree).toEqual([]);
    expect((await made.send("scout", "next")).status).toBe("completed");
  }, 30_000);

  it("C3 (review 296): the owner's line names the pid s could not end beside a task claude refused to stop", async () => {
    const fake: Fake = { tree: [], fail: 0, end: "declined", closed: true };
    const task = (subtype: string) => ({ type: "raw" as const, data: { type: "system", subtype, task_id: "t1" } });
    fake.onTurn = (turn, emit) => { if (turn === 1) { fake.tree.push(CHILD); emit(task("task_started")); } };
    fake.onInterrupt = (emit) => emit({ type: "error", data: { kind: "other", message: "Claude did not stop background task t1 (refused)", task: "t1" } });
    const { made, of } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    await made.interrupt("scout");
    expect((await run).error?.message).toMatch(/background task t1 reported, and 1 process the turn started could not be ended \(pid 900\), so the session was closed to end it/);
    await made.open("scout");
  });

  it("C4 (review 296): on Windows a server's path matches in another case; elsewhere case still counts", () => {
    const service: SessionService = { name: "typescript7", command: "node", args: ["C:\\Repo\\Plugins\\ts\\start-server.mjs"], helpers: ["--LSP --stdio"] };
    const line = `"c:\\Program Files\\nodejs\\node.exe" c:/repo/plugins/ts/start-server.mjs`;
    expect([servesAs(service, line, false, "win32"), servesAs(service, "/tools/tsgo --lsp --stdio", true, "win32")]).toEqual([true, true]);
    expect([servesAs(service, line, false, "linux"), servesAs(service, "/tools/tsgo --lsp --stdio", true, "linux")]).toEqual([false, false]);
  });

  it("C4: a declared language server and its helper started during a turn hold nothing, and s leaves them running", async () => {
    const services: SessionService[] = [{ name: "typescript7", command: "node", args: ["/plugins/ts/scripts/start-server.mjs"], helpers: ["--lsp --stdio"] }];
    const commands = { [SERVER.pid]: `"C:\\Program Files\\nodejs\\node.exe" /plugins/ts/scripts/start-server.mjs`, [HELPER.pid]: "/tools/tsgo --lsp --stdio", [CHILD.pid]: "npm run build" };
    const fake: Fake = { tree: [], fail: 0, services, commands };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(SERVER, HELPER); if (turn === 2) fake.tree.push(CHILD); };
    const { made, of } = await office(fake);
    await made.open("scout");
    expect((await made.send("scout", "edit a.ts")).status).toBe("completed");
    expect(of("background_work")).toEqual([]);
    // A build the turn starts is still its work; s ends it and leaves the server and its helper running.
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    expect(of("background_work")[0]).toMatchObject({ processes: [CHILD] });
    await made.interrupt("scout");
    expect((await run).error?.message).toMatch(/1 process it started was ended/);
    expect(fake.tree).toEqual([SERVER, HELPER]);
  });

  it("C4: the helper's command alone, with no declared server running, is the turn's work", async () => {
    const services: SessionService[] = [{ name: "typescript7", command: "node", args: ["/plugins/ts/scripts/start-server.mjs"], helpers: ["--lsp --stdio"] }];
    const fake: Fake = { tree: [], fail: 0, services, commands: { [HELPER.pid]: "/tools/tsgo --lsp --stdio" } };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(HELPER); };
    const { made, of } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "run tsgo");
    await until(() => of("background_work").length > 0);
    fake.tree.splice(0);
    expect((await run).status).toBe("completed");
  });

  it("C2 (review 298): a CLI that never started has its turn sent, whose error is the launch failure, with no listing tried again", async () => {
    const fake: Fake = { tree: [], fail: 0, unstarted: true };
    const { made, sent, lists } = await office(fake);
    await made.open("scout");
    const before = lists();
    const result = await made.send("scout", "one");
    expect([result.status, sent(), lists() - before]).toEqual(["failed", 1, 2]);
    expect(result.error?.message).toMatch(/spawn codex ENOENT/);
    expect(result.error?.message).not.toMatch(/could not be listed/);
  });

  it("C3 (review 298): a stop during a first turn's failing start listing waits for that listing only, and sends nothing", async () => {
    const fake: Fake = { tree: [], fail: Infinity, listMs: 50 };
    const { made, sent, lists } = await office(fake);
    await made.open("scout");
    const before = lists();
    const run = made.send("scout", "one");
    await until(() => lists() > before);
    await made.interrupt("scout");
    const result = await run;
    // One start listing (none tried again) and the turn end's one.
    expect([result.status, sent(), lists() - before]).toEqual(["interrupted", 0, 2]);
  });

  it("C2 (review 296): a command line read under the stop gets its budget, which ends its helper when it runs out", async () => {
    const services: SessionService[] = [{ name: "typescript7", command: "node", args: ["/plugins/ts/scripts/start-server.mjs"], helpers: ["--lsp --stdio"] }];
    const fake: Fake = { tree: [], fail: 0, services };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(CHILD); };
    fake.onEnd = () => { fake.onEnd = undefined; fake.tree.push(OTHER); };
    const { made, of, reads, signals } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    await made.interrupt("scout");
    expect((await run).error?.message).toMatch(/2 processes it started were ended/);
    expect(signals[0]).toBeDefined();
    expect(reads).toContain(signals[0]);
  });

  it("C2 (review 309): a poll's command-line read begun before the stop is cut short by it, so the stop's budget starts then", async () => {
    const services: SessionService[] = [{ name: "typescript7", command: "node", args: ["/plugins/ts/scripts/start-server.mjs"], helpers: ["--lsp --stdio"] }];
    const fake: Fake = { tree: [], fail: 0, services };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(CHILD); };
    const { made, of, reads } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    // A process joins; the next poll reads its command line, and that read hangs before any stop.
    const before = reads.length;
    fake.hangRead = true;
    fake.tree.push(OTHER);
    await until(() => reads.length > before);
    const read = reads.at(-1);
    await made.interrupt("scout");
    const result = await Promise.race([run, wait(5_000).then(() => "hung" as const)]);
    expect(result).not.toBe("hung");
    expect(read?.aborted).toBe(true);
    // A read cut short can't tell OTHER from a session service, so it is the turn's work, ended with CHILD.
    expect(result !== "hung" && result.error?.message).toMatch(/2 processes it started were ended/);
  });

  it("C1 (review 314): a stop that cuts a tasks-only hold's listing short lists once more and ends the process that joined before it", async () => {
    const fake: Fake = { tree: [], fail: 0, listMs: 300 };
    const task = (subtype: string, status?: string) => ({ type: "raw" as const, data: { type: "system", subtype, task_id: "t1", ...(status ? { status } : {}) } });
    fake.onTurn = (turn, emit) => { if (turn === 1) emit(task("task_started")); };
    // Claude's stop_task answers for the task: stopped, so no follow-up turn.
    fake.onInterrupt = (emit) => emit(task("task_notification", "stopped"));
    const { made, of, signals, lists } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    // The task starts a process while a poll's listing is in flight; the owner's stop then cuts that listing short.
    const before = lists();
    await until(() => lists() > before);
    fake.tree.push(CHILD);
    await made.interrupt("scout");
    expect((await run).error?.message).toMatch(/1 process it started was ended/);
    expect(signals).toHaveLength(1);
    expect(fake.tree).toEqual([]);
  }, 30_000);

  it("C2 (review 314): after a stop cuts a poll short, the stop's ends begin at once, not after the next poll's wait", async () => {
    const fake: Fake = { tree: [], fail: 0, listMs: 300, pollMs: 5_000 };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(CHILD); };
    const { made, of, signals, lists } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    const before = lists();
    await until(() => lists() > before, { timeoutMs: 15_000 });
    const asked = performance.now();
    await made.interrupt("scout");
    expect((await run).error?.message).toMatch(/1 process it started was ended/);
    expect(signals).toHaveLength(1);
    // The poll is 5 s: an end only after it would come at least that long after the stop.
    expect(performance.now() - asked).toBeLessThan(4_000);
  }, 40_000);

  it("C1 (review 312): the close's signal reaches the probe of containment's guard hold, which ends its helper", async () => {
    const LATE = { pid: 9905, startTime: 94 };
    let open = (): void => {};
    const fake: Fake = { tree: [], fail: 0, end: "declined", hangProbe: LATE.pid, lateGate: new Promise((done) => { open = done; }) };
    fake.onTurn = (turn) => { if (turn === 1) { fake.tree.push(CHILD); fake.late = LATE; } };
    const { made, of, closed, probes } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    await made.interrupt("scout");
    // The stop could not end CHILD; the stopped turn's late listing names LATE, and the guard's hold probes it, which hangs.
    await until(() => closed() > 0, { timeoutMs: 30_000 });
    open();
    await until(() => probes.length > 0, { timeoutMs: 30_000 });
    await made.closeSession("scout").catch(() => {});
    expect(probes[0]?.aborted).toBe(true);
    // The probe cut short can't tell, so the tree's state is unknown (PO-15): the hold is cut short, never ended.
    expect((await run).error?.message).toMatch(/could not be ended \(pid 900\)[\s\S]*may still be running/);
    expect(of("containment_turn").at(-1)).toMatchObject({ ended: false });
    // The reconnect sweeps the down session's record.
    fake.hangProbe = undefined;
    fake.end = "ended";
    await made.open("scout");
  }, 45_000);

  it("C2 (review 296): a listing that comes back after the stop's budget and the record's removal writes no record again", async () => {
    const LATE = { pid: 9902, startTime: 99 };
    let open = (): void => {};
    const fake: Fake = { tree: [], fail: 0, end: "declined", lateGate: new Promise((done) => { open = done; }) };
    fake.onTurn = (turn) => { if (turn === 1) { fake.tree.push(CHILD); fake.late = LATE; } };
    const { made, repo, of } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    await made.interrupt("scout");
    // The guard's hold has begun (a close before it would not cut it short).
    await until(() => (made as unknown as { sessions: Map<string, { guardHold?: AbortController }> }).sessions.get("scout")?.guardHold !== undefined, { timeoutMs: 30_000 });
    expect(recorded(repo.dir)).toContain(CHILD.pid);
    // Review 309 C1: containment's guard waits for that listing; the close cuts it short (keeping the record, PO-15), the
    // reconnect removes the down session's record, and the stopped turn's listing comes back only then.
    await made.closeSession("scout").catch(() => {});
    expect((await run).error?.message).toMatch(/1 process it started could not be ended \(pid 900\)[\s\S]*may still be running/);
    fake.end = "ended";
    await made.open("scout");
    open();
    await wait(200);
    expect(recorded(repo.dir)).not.toContain(LATE.pid);
    expect(recorded(repo.dir)).not.toContain(CHILD.pid);
  }, 45_000);

  it("C1 (review 310): a close that arrives during the failed teardown, before the guard's hold, cuts that hold short", async () => {
    const LATE = { pid: 9904, startTime: 97 };
    let open = (): void => {}, torn = (): void => {};
    const fake: Fake = { tree: [], fail: 0, end: "declined", lateGate: new Promise((done) => { open = done; }), closeGate: new Promise((done) => { torn = done; }) };
    fake.onTurn = (turn) => { if (turn === 1) { fake.tree.push(CHILD); fake.late = LATE; } };
    const { made, repo, of, closed } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    await made.interrupt("scout");
    // The stop could not end CHILD, so the turn's teardown has begun; the owner closes before the guard's hold exists.
    await until(() => closed() > 0, { timeoutMs: 30_000 });
    expect((made as unknown as { sessions: Map<string, { guardHold?: AbortController }> }).sessions.get("scout")?.guardHold).toBeUndefined();
    const closing = made.closeSession("scout").then(() => "closed", () => "failed");
    await wait(20);
    torn();
    // The late listing never comes back while the close waits: the hold starts cut short, and the record stays (PO-15).
    const result = await Promise.race([run, wait(5_000).then(() => "hung" as const)]);
    expect(result).not.toBe("hung");
    expect(result !== "hung" && result.error?.message).toMatch(/1 process it started could not be ended \(pid 900\)[\s\S]*may still be running/);
    expect(of("containment_turn").at(-1)).toMatchObject({ ended: false });
    expect(await closing).toBe("failed");
    expect(recorded(repo.dir)).toContain(CHILD.pid);
    // The reconnect sweeps the down session's record; the late listing comes back only then.
    fake.end = "ended";
    await made.open("scout");
    open();
  }, 45_000);

  it("C1 (review 309): a late listing naming a live child after the failed teardown keeps containment's guard open until it ends", async () => {
    const LATE = { pid: 9903, startTime: 98 };
    let open = (): void => {}, settled = false;
    const fake: Fake = { tree: [], fail: 0, end: "declined", lateGate: new Promise((done) => { open = done; }) };
    fake.onTurn = (turn) => { if (turn === 1) { fake.tree.push(CHILD); fake.late = LATE; } };
    const { made, of, closed } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build").finally(() => { settled = true; });
    await until(() => of("background_work").length > 0);
    await made.interrupt("scout");
    // The stop could not end CHILD, so the CLI's tree was closed; a child it started late still runs, named only by the
    // stopped turn's listing, which comes back after the record was first read.
    await until(() => closed() > 0, { timeoutMs: 30_000 });
    fake.tree.push(LATE);
    fake.end = "ended";
    await wait(200);
    expect(settled).toBe(false);
    open();
    const result = await run;
    expect(fake.tree).not.toContainEqual(LATE);
    expect(result.error?.message).toMatch(/the processes it named have stopped/);
    expect(of("containment_turn").at(-1)).toMatchObject({ ended: true });
    await made.open("scout");
    expect((await made.send("scout", "next")).status).toBe("completed");
  }, 45_000);
});
