import { connect, createServer, type Socket } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { makeRoster } from "../core/roster.testutil.js";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { windowsOnly } from "./windowsOnly.testutil.js";
import { PassThrough } from "node:stream";
import { processStartTime, startOfficeServer, startTimeFrom, type OfficeServer, type SendResponse, type ServerOptions } from "./server.js";
import { runPostOffice, bootstrapLease } from "./main.js";
import type { StartTimeOf } from "./lock.js";
import type { LeaseClock } from "./lease.js";
import type { OfficeEvent } from "./postOffice.js";
import type { ChannelEvent, ChannelFactory } from "./channel.js";
import { credential, factory, roster, until } from "./fixture-main.testutil.js";

const servers: OfficeServer[] = [];
const repos: ReturnType<typeof makeRepo>[] = [];
const sockets: Socket[] = [];
/** A fake process table: this process and the one that started it exist; nothing else does. */
const stamps: StartTimeOf = async (pid) => pid === process.pid ? "1000" : pid === process.ppid ? "50" : null;
async function setup(lease?: { session: string }, leaseClock?: LeaseClock, extra: Partial<ServerOptions> = {}) {
  const repo = makeRepo(); repos.push(repo);
  const events: OfficeEvent[] = [];
  const server = await startOfficeServer({ cwd: repo.dir, credential, roster, channelFactory: factory, lease, live: !lease, leaseClock, startTimeOf: stamps, ...extra, onEvent: (event) => events.push(event) }); servers.push(server);
  return { repo, server, events };
}
const freePort = () => new Promise<number>((done, fail) => {
  const probe = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  });
});
/** A synthetic build soldier whose turn n writes "turn n" to each of `writes` in its worktree. */
async function builder(writes: string[]) {
  const repo = makeRepo(); repos.push(repo);
  const builders = makeRoster({ tank: { cli: "claude", model: "synthetic", roles: ["build"], write: true } });
  let turns = 0;
  const server = await startOfficeServer({ cwd: repo.dir, credential, roster: builders, live: true, channelFactory: (options) => ({
    async send() {
      turns++;
      for (const path of writes) { await mkdir(dirname(join(options.cwd, path)), { recursive: true }); await writeFile(join(options.cwd, path), `turn ${turns}\n`); }
      return { status: "completed", text: "done", refusal: false };
    },
    async interrupt() {}, async respondApproval() {}, async close() {},
  }) }); servers.push(server);
  return { repo, server };
}
/** The fields the card reads: `Delivery` in plugins/shadow-army/hooks/register.ts at fab6f82, copied. */
interface Delivery { status: string; summary?: string; error?: { message?: string }; applied?: string[]; reverted?: string[]; reason?: string }
const command = (server: OfficeServer, value: Record<string, unknown>) => fetch(`${server.url}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify(value) });
afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.destroy());
  await Promise.all(servers.splice(0).map((server) => server.close()));
  repos.splice(0).forEach((repo) => repo.cleanup());
});
describe("M1 authenticated loopback command server", () => {
  it("a released mod session cannot renew or keep its folder alive", async () => {
    const { repo, server, events } = await setup({ session: "current" });
    expect((await command(server, { action: "renew", session: "old" })).status).toBe(400);
    expect((await command(server, { action: "renew", session: "current" })).status).toBe(200);
    expect((await command(server, { action: "release", session: "current" })).status).toBe(200);
    await server.close();
    expect(events.filter((event) => event.type === "lease_ended")).toEqual([
      { type: "lease_ended", data: { session: "current", reason: "Claude Code ended" } },
    ]);
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  it("30 s without a renewal on the fake clock close the office, and a renewal 10 s apart keeps it", async () => {
    let now = 0; let check = () => {};
    const { repo, server, events } = await setup({ session: "expired" }, { now: () => now, every: (fn) => { check = fn; return () => {}; } });
    const run = (seconds: number) => { for (let i = 0; i < seconds; i++) { now += 1000; check(); } };
    for (let i = 0; i < 6; i++) { run(10); expect((await command(server, { action: "renew", session: "expired" })).status).toBe(200); }
    expect(events.some((event) => event.type === "lease_ended")).toBe(false);
    run(30);
    await until(() => events.some((event) => event.type === "lease_ended"));
    await server.close();
    expect(events.find((event) => event.type === "lease_ended")?.data).toEqual({ session: "expired", reason: "no renewal from the mod for 30 s" });
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  it.each([
    ["logout", "the owner logged out"],
    ["prompt_input_exit", "Claude Code ended"],
    ["other", "Claude Code ended"],
  ])("a release at a %s end reports %s as the shutdown's reason (C2)", async (reason, ended) => {
    const { server, events } = await setup({ session: "current" });
    expect((await command(server, { action: "release", session: "current", reason })).status).toBe(200);
    await server.close();
    expect(events.filter((event) => event.type === "lease_ended")).toEqual([{ type: "lease_ended", data: { session: "current", reason: ended } }]);
  }, 20_000);

  it("refuses a release whose reason is not a session.end reason, and keeps the lease (C2)", async () => {
    const { server, events } = await setup({ session: "current" });
    expect((await command(server, { action: "release", session: "current", reason: "Logout now!" })).status).toBe(400);
    expect((await command(server, { action: "renew", session: "current" })).status).toBe(200);
    expect(events.some((event) => event.type === "lease_ended")).toBe(false);
  });

  it("logs the lease's start, a long step and each refusal, and no renewal (C3)", async () => {
    let now = 0; let check = () => {};
    const { repo, server, events } = await setup({ session: "army" }, { now: () => now, every: (fn) => { check = fn; return () => {}; } });
    expect((await command(server, { action: "renew", session: "army" })).status).toBe(200);
    now += 9_000; check();
    expect((await command(server, { action: "renew", session: "old" })).status).toBe(400);
    expect((await command(server, { action: "release", session: "army" })).status).toBe(200);
    await server.close();
    const lease = [
      { type: "lease_started", data: { session: "army" } },
      { type: "lease_long_step", data: { session: "army", stepMs: 9_000 } },
      { type: "lease_refused", data: { session: "army", action: "renew", reason: "mod lease belongs to another session" } },
      { type: "lease_ended", data: { session: "army", reason: "Claude Code ended" } },
    ];
    expect(events.filter((event) => event.type.startsWith("lease_"))).toEqual(lease);
    const log = (await readFile(join(repo.dir, ".shadow", "v2", "logs", "post-office.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    expect(log.filter((line) => String(line.type).startsWith("lease_")).map(({ type, data }) => ({ type, data }))).toEqual(lease);
  }, 20_000);

  it.each([
    [{}, /exactly one/],
    [{ lease: { session: "army" }, live: true }, /exactly one/],
    [{ lease: { session: "" } }, /session id/],
  ])("refuses to start, before taking the folder, with no launcher, both, or no session id (C1)", async (launcher, error) => {
    const repo = makeRepo(); repos.push(repo);
    await expect(startOfficeServer({ cwd: repo.dir, credential, roster, channelFactory: factory, ...launcher })).rejects.toThrow(error);
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads the launcher from the bootstrap: the mod's needs a session id, and only `sa live`'s has no lease (C1)", () => {
    expect(bootstrapLease({ credential, mode: "mod", lease: { session: "army" } })).toEqual({ lease: { session: "army" } });
    expect(bootstrapLease({ credential, mode: "live" })).toEqual({ live: true });
    expect(() => bootstrapLease({ credential })).toThrow(/names no launcher/);
    expect(() => bootstrapLease({ credential, lease: { session: "army" } })).toThrow(/names no launcher/);
    expect(() => bootstrapLease({ credential, mode: "mod" })).toThrow(/no valid session id/);
    expect(() => bootstrapLease({ credential, mode: "mod", lease: {} })).toThrow(/no valid session id/);
    expect(() => bootstrapLease({ credential, mode: "live", lease: { session: "army" } })).toThrow(/no lease/);
  });

  it("a post office with no lease, as `sa live` starts it, refuses renew and release and runs on", async () => {
    const { server, events } = await setup();
    const renewed = await command(server, { action: "renew", session: "current" });
    expect(renewed.status).toBe(400);
    expect(await renewed.json()).toEqual({ error: "post office has no mod session lease" });
    expect((await command(server, { action: "release", session: "current" })).status).toBe(400);
    expect((await command(server, { action: "army" })).status).toBe(200);
    expect(events.some((event) => event.type === "lease_ended")).toBe(false);
  });

  it("only binds loopback, authenticates every request and has no HTTP event stream", async () => {
    const { repo, server } = await setup();
    await expect(startOfficeServer({ cwd: repo.dir, credential, host: "0.0.0.0" })).rejects.toThrow("non-loopback");
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    for (const headers of [{}, { Authorization: `Bearer ${"cd".repeat(32)}` }]) {
      const response = await fetch(`${server.url}/command`, { method: "POST", headers, body: JSON.stringify({ action: "army" }) });
      expect(response.status).toBe(401);
    }
    const auth = { Authorization: `Bearer ${credential}` };
    for (const path of ["/command", "/events"]) {
      const response = await fetch(`${server.url}${path}`, { headers: auth });
      expect(response.status).toBe(404); expect(response.headers.get("content-type")).toBe("application/json");
    }
    const response = await command(server, { action: "army" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }, 20_000);

  it("C1: the mod's sequence (army, claimless open, claimed send) opens the writer and applies its turn", async () => {
    const { repo, server } = await builder(["src/a.ts"]);
    // The exact calls `send()` in plugins/shadow-army/hooks/register.ts (fab6f82) makes, twice.
    const rounds: SendResponse[] = [];
    for (const round of [1, 2]) {
      expect((await command(server, { action: "army" })).status).toBe(200);
      const opened = await (await command(server, { action: "open", soldier: "tank" })).json() as { result: { session: string; branch?: string } };
      // The first open is claimless and read-only; the second finds the writer the first send opened.
      expect(opened.result.branch === undefined).toBe(round === 1);
      const sent = await command(server, { action: "send", soldier: "tank", text: "edit", claims: ["src/a.ts"] });
      expect(sent.status).toBe(200);
      rounds.push(((await sent.json()) as { result: SendResponse }).result);
    }
    expect(rounds.map((result) => [result.status, result.write?.inScope])).toEqual([["completed", ["src/a.ts"]], ["completed", ["src/a.ts"]]]);
    expect(rounds[0]!.applied).toEqual(["src/a.ts"]);
    expect(await readFile(join(repo.dir, "src/a.ts"), "utf8")).toBe("turn 1\n");
  }, 60_000); // 26-27 s before the gate on Windows; each gate adds the trust store's ACL check (review 227 C1).

  it("ARM-7: army, open and send answer with the card; trust accepts only the card shown, by its identity (#143 C4)", async () => {
    const files = { "README.md": "x\n", "shadow.config.json": JSON.stringify({ soldiers: { scout: { cli: "claude", model: "synthetic", autonomy: "auto" } } }),
      "orchestratorDelegate.md": "---\nsoldiers:\n  scout:\n    roles: [review]\n    write: false\n---\nguide\n", "agent.md": "" };
    const repo = makeRepo(files); repos.push(repo);
    const trustHome = await mkdtemp(join(homedir(), ".sa-test-trust-home-"));
    try {
      const server = await startOfficeServer({ cwd: repo.dir, credential, channelFactory: factory, live: true, startTimeOf: stamps, trustHome }); servers.push(server);
      const answer = async (value: Record<string, unknown>) => ((await (await command(server, value)).json()) as { result: { trust: { card: string; rows: Array<{ kind: string; hash?: string }> } } }).result.trust;
      const shown = await answer({ action: "army" });
      expect(shown.rows.filter((row) => row.kind === "file")).toHaveLength(3);
      expect((await answer({ action: "open", soldier: "scout" })).card).toBe(shown.card);
      expect((await answer({ action: "send", soldier: "scout", text: "hi" })).card).toBe(shown.card);
      const hashes = shown.rows.flatMap((row) => row.kind === "file" ? [row.hash] : []);
      const stale = await command(server, { action: "trust", card: "an-older-card", hashes });
      expect(stale.status).toBe(400);
      expect(((await stale.json()) as { error: string }).error).toContain("no longer the one waiting");
      expect((await command(server, { action: "trust", card: shown.card, hashes })).status).toBe(200);
      const army = ((await (await command(server, { action: "army" })).json()) as { result: Array<{ key: string; autonomy: string }> }).result;
      expect(army.map((soldier) => [soldier.key, soldier.autonomy])).toEqual([["scout", "auto"]]);
    } finally { await rm(trustHome, { recursive: true, force: true }); }
  }, 30_000);

  it("C1: a read-only session a turn already used is not replaced by a claimed send", async () => {
    const { server } = await builder([]);
    await command(server, { action: "open", soldier: "tank" });
    expect((await command(server, { action: "send", soldier: "tank", text: "look" })).status).toBe(200);
    const refused = await command(server, { action: "send", soldier: "tank", text: "edit", claims: ["src/a.ts"] });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("read-only session");
  }, 30_000);

  it("C2: refuses an empty claim list, and a claimless send to a writer; claimless read-only sends still work", async () => {
    const { server } = await builder(["src/a.ts"]);
    for (const claims of [[], [""], "src/a.ts"]) {
      expect((await command(server, { action: "open", soldier: "tank", claims })).status).toBe(400);
      expect((await command(server, { action: "send", soldier: "tank", text: "edit", claims })).status).toBe(400);
    }
    expect((await command(server, { action: "send", soldier: "tank", text: "edit", claims: ["src/a.ts"] })).status).toBe(200);
    const claimless = await command(server, { action: "send", soldier: "tank", text: "edit" });
    expect(claimless.status).toBe(400);
    expect(((await claimless.json()) as { error: string }).error).toContain("needs its claims");
    expect((await command(server, { action: "close", soldier: "tank" })).status).toBe(200);
    const readOnly = await command(server, { action: "send", soldier: "tank", text: "look" });
    expect(readOnly.status).toBe(200);
    expect(((await readOnly.json()) as { result: SendResponse }).result.write).toBeUndefined();
  }, 60_000); // as C1 above: near 30 s before the gate.

  it("C6: a rejected claimed open or send does not mark the soldier a writer; a read-only send still works", async () => {
    const { server } = await builder(["src/a.ts"]);
    const bad = ["../outside"];
    for (const action of ["open", "send"]) {
      const rejected = await command(server, { action, soldier: "tank", text: "edit", claims: bad });
      expect(rejected.status).toBe(400);
      const readOnly = await command(server, { action: "send", soldier: "tank", text: "look" });
      expect(readOnly.status).toBe(200);
      expect(((await readOnly.json()) as { result: SendResponse }).result.write).toBeUndefined();
      expect((await command(server, { action: "close", soldier: "tank" })).status).toBe(200);
    }
  }, 30_000);

  it("C6: a claimed send that fails against a used read-only session leaves it read-only, and a real writer still refuses a claimless send", async () => {
    const { server } = await builder([]);
    expect((await command(server, { action: "send", soldier: "tank", text: "look" })).status).toBe(200);
    expect((await command(server, { action: "send", soldier: "tank", text: "edit", claims: ["src/a.ts"] })).status).toBe(400);
    expect((await command(server, { action: "send", soldier: "tank", text: "look again" })).status).toBe(200);
    expect((await command(server, { action: "close", soldier: "tank" })).status).toBe(200);
    expect((await command(server, { action: "open", soldier: "tank", claims: ["src/a.ts"] })).status).toBe(200);
    const claimless = await command(server, { action: "send", soldier: "tank", text: "look" });
    expect(claimless.status).toBe(400);
    expect(((await claimless.json()) as { error: string }).error).toContain("needs its claims");
  }, 30_000);

  it("#94 C10: a claimless send rejected while a claimed send owns the writer cannot later reach that writer without claims", async () => {
    const repo = makeRepo(); repos.push(repo);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const server = await startOfficeServer({ cwd: repo.dir, credential, roster: makeRoster({ tank: { cli: "claude", model: "synthetic", roles: ["build"], write: true } }), live: true, channelFactory: () => ({
      async send() { started(); await gate; return { status: "completed", text: "done", refusal: false }; },
      async interrupt() {}, async respondApproval() {}, async close() {},
    }) }); servers.push(server);
    const owner = command(server, { action: "send", soldier: "tank", text: "edit", claims: ["src/a.ts"] });
    await running;
    const overlapping = await command(server, { action: "send", soldier: "tank", text: "look" });
    expect(overlapping.status).toBe(400);
    release();
    expect((await owner).status).toBe(200);
    const claimless = await command(server, { action: "send", soldier: "tank", text: "look" });
    expect(claimless.status).toBe(400);
    expect(((await claimless.json()) as { error: string }).error).toContain("needs its claims");
  }, 30_000);

  it("C3: send returns the top-level fields the card reads for applied, refused and reverted outcomes", async () => {
    const reads = (result: SendResponse): Delivery => result;
    const turn = async (writes: string[], claims: string[], prepare?: (dir: string) => Promise<void>) => {
      const { repo, server } = await builder(writes);
      await prepare?.(repo.dir);
      const response = await command(server, { action: "send", soldier: "tank", text: "edit", claims });
      expect(response.status).toBe(200);
      return reads(((await response.json()) as { result: SendResponse }).result);
    };
    const applied = await turn(["src/a.ts"], ["src/a.ts"]);
    expect([applied.status, applied.applied, applied.reverted, applied.reason]).toEqual(["completed", ["src/a.ts"], undefined, undefined]);
    // The owner's own edit to the claimed file clashes, so nothing is applied and the reason says why.
    const refused = await turn(["src/a.ts"], ["src/a.ts"], async (dir) => { await mkdir(join(dir, "src"), { recursive: true }); await writeFile(join(dir, "src/a.ts"), "the owner's\n"); });
    expect([refused.applied, refused.reverted]).toEqual([undefined, undefined]);
    expect(refused.reason).toMatch(/\S/);
    const reverted = await turn(["src/a.ts", "src/b.ts"], ["src/a.ts"]);
    expect([reverted.applied, reverted.reverted, reverted.reason]).toEqual([["src/a.ts"], ["src/b.ts"], undefined]);
  }, 60_000);

  it("takes the PO-1 lock with its port and starter, refuses a second start, and releases it on shutdown", async () => {
    const { repo, server } = await setup();
    const options = { cwd: repo.dir, credential, roster, live: true, channelFactory: factory, startTimeOf: stamps };
    const dir = join(repo.dir, ".shadow", "v2", "lock");
    const text = await readFile(join(dir, "1.lock"), "utf8");
    expect(text).not.toContain(credential);
    expect(JSON.parse(text)).toEqual({ pid: process.pid, startTime: "1000", port: Number(new URL(server.url).port), starter: { pid: process.ppid, startTime: "50" } });
    await expect(startOfficeServer(options)).rejects.toThrow("the army is still closing");
    expect(await readFile(join(dir, "1.lock"), "utf8")).toBe(text);
    await server.close();
    expect(JSON.parse(await readFile(join(dir, "1.lock"), "utf8"))).toEqual({ released: true });
    servers.push(await startOfficeServer(options));
  }, 20_000);

  it("replaces a lock whose process is gone and logs it, and starts nothing without a start time", async () => {
    const repo = makeRepo(); repos.push(repo);
    const dir = join(repo.dir, ".shadow", "v2", "lock");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "1.lock"), JSON.stringify({ pid: 4242, startTime: "7", port: 1, starter: { pid: 4243, startTime: "8" } }));
    const logged: Record<string, unknown>[] = [];
    const server = await startOfficeServer({ cwd: repo.dir, credential, roster, live: true, channelFactory: factory, startTimeOf: stamps, log: (record) => { logged.push(record); }, memoryProtection: "memory protection: Yama ptrace_scope 1" }); servers.push(server);
    expect(logged).toContainEqual({ type: "memory_protection", line: "memory protection: Yama ptrace_scope 1" });
    expect(logged.some((r) => r.type === "lock" && String(r.line).includes("no process has its pid"))).toBe(true);
    const other = makeRepo(); repos.push(other);
    await expect(startOfficeServer({ cwd: other.dir, credential, roster, live: true, channelFactory: factory, startTimeOf: async () => null })).rejects.toThrow("lock not written");
  }, 20_000);

  it("reads this system's creation stamp the same way twice, and none for a pid with no process", async () => {
    const first = await processStartTime(process.pid);
    expect(first).toMatch(/\S/);
    expect(await processStartTime(process.pid)).toBe(first);
    expect(await processStartTime(2_000_000_000)).toBeNull();
  }, 20_000);

  it("writes the refusal reports and the memory-protection line to post-office.jsonl through the office's own writer", async () => {
    const timers: (() => void)[] = [];
    const { repo, server } = await setup(undefined, undefined, { memoryProtection: "memory protection: Yama ptrace_scope 1", refusalTimer: (fn) => { timers.push(fn); return () => {}; } });
    const refuse = (n: number) => Promise.all(Array.from({ length: n }, () => fetch(`${server.url}/command`, { method: "POST", headers: { Authorization: `Bearer ${"cd".repeat(32)}` }, body: "{}" })));
    await refuse(3);
    timers.shift()!();
    await server.close();
    const lines = (await readFile(join(repo.dir, ".shadow", "v2", "logs", "post-office.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((r) => r.type === "command_refused").map((r) => (r.data as { count?: number }).count)).toEqual([undefined, 2]);
    expect(lines).toContainEqual(expect.objectContaining({ type: "memory_protection", data: { line: "memory protection: Yama ptrace_scope 1" } }));
    expect(JSON.stringify(lines)).not.toContain(credential);
  }, 30_000);

  it("writes no early count to post-office.jsonl when shutdown falls inside a refusal minute", async () => {
    const { repo, server } = await setup(undefined, undefined, { refusalTimer: () => () => {} });
    await Promise.all(Array.from({ length: 5 }, () => fetch(`${server.url}/command`, { method: "POST", headers: { Authorization: `Bearer ${"cd".repeat(32)}` }, body: "{}" })));
    await server.close();
    const lines = (await readFile(join(repo.dir, ".shadow", "v2", "logs", "post-office.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { type: string; data?: { count?: number } });
    expect(lines.filter((r) => r.type === "command_refused").map((r) => r.data?.count)).toEqual([undefined]);
  }, 30_000);

  it("the normal entry point writes its memory-protection line to post-office.jsonl", async () => {
    const repo = makeRepo(); repos.push(repo);
    const stdin = new PassThrough();
    stdin.end(`${JSON.stringify({ credential, mode: "mod", lease: { session: "army" } })}\n`);
    const office = await runPostOffice({ cwd: repo.dir, roster, channelFactory: factory, startTimeOf: stamps, onShutdown: () => {} },
      { stdin, protect: async () => "memory protection: Yama ptrace_scope 2" });
    await office!.close();
    const text = await readFile(join(repo.dir, ".shadow", "v2", "logs", "post-office.jsonl"), "utf8");
    expect(text).toContain("memory protection: Yama ptrace_scope 2");
    expect(text).not.toContain(credential);
  }, 20_000);

  it("runs no command until the lock is held: a request during a slow identity lookup gets 503", async () => {
    const repo = makeRepo(); repos.push(repo);
    const port = await freePort();
    let open!: () => void; const gate = new Promise<void>((done) => { open = done; });
    let asked!: () => void; const lookup = new Promise<void>((done) => { asked = done; });
    const events: OfficeEvent[] = [];
    const starting = startOfficeServer({ cwd: repo.dir, credential, roster, live: true, channelFactory: factory, port, onEvent: (event) => events.push(event),
      startTimeOf: async (pid) => { asked(); await gate; return stamps(pid); } });
    await lookup;
    const early = await fetch(`http://127.0.0.1:${port}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}` }, body: JSON.stringify({ action: "open", soldier: "scout" }) });
    expect(early.status).toBe(503);
    open();
    const server = await starting; servers.push(server);
    expect(events.some((event) => event.soldier)).toBe(false);
    expect((await command(server, { action: "army" })).status).toBe(200);
  }, 20_000);

  it("refuses when a holder's identity can't be read, and gives null only for a pid confirmed gone", async () => {
    const failing = async (): Promise<string> => { throw new Error("EACCES"); };
    await expect(startTimeFrom(process.pid, failing)).rejects.toThrow("start time of pid");
    expect(await startTimeFrom(2_000_000_000, failing)).toBeNull();
    const repo = makeRepo(); repos.push(repo);
    const dir = join(repo.dir, ".shadow", "v2", "lock");
    await mkdir(dir, { recursive: true });
    const holder = JSON.stringify({ pid: 4242, startTime: "7", port: 1, starter: { pid: 4243, startTime: "8" } });
    await writeFile(join(dir, "1.lock"), holder);
    const unsure: StartTimeOf = async (pid) => { if (pid === 4242) throw new Error("the start time of pid 4242 is unavailable"); return stamps(pid); };
    await expect(startOfficeServer({ cwd: repo.dir, credential, roster, live: true, channelFactory: factory, startTimeOf: unsure })).rejects.toThrow("lock not written");
    expect(await readFile(join(dir, "1.lock"), "utf8")).toBe(holder);
  }, 20_000);

  it("records the bootstrap's Claude Code as starter: a reloaded relay is told it is closing, another host that it runs", async () => {
    const table: StartTimeOf = async (pid) => pid === 777 ? "77" : pid === 888 ? "88" : stamps(pid);
    const { repo, server } = await setup(undefined, undefined, { starter: 777, startTimeOf: table });
    expect(JSON.parse(await readFile(join(repo.dir, ".shadow", "v2", "lock", "1.lock"), "utf8")).starter).toEqual({ pid: 777, startTime: "77" });
    const again = (starter: number) => startOfficeServer({ cwd: repo.dir, credential, roster, live: true, channelFactory: factory, starter, startTimeOf: table });
    await expect(again(777)).rejects.toThrow("the army is still closing");
    await expect(again(888)).rejects.toThrow(`the army is already running in this folder (pid ${process.pid})`);
    expect(server.url).toMatch(/^http/);
  }, 20_000);

  it("takes M1a's post-office.lock too: a live M1a office refuses the start, a gone one is replaced, and close removes it", async () => {
    const repo = makeRepo(); repos.push(repo);
    const legacy = join(repo.dir, ".shadow", "v2", "post-office.lock");
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify({ pid: process.ppid }));
    const options = { cwd: repo.dir, credential, roster, live: true, channelFactory: factory, startTimeOf: stamps };
    await expect(startOfficeServer(options)).rejects.toThrow("an older post office");
    expect(await readFile(legacy, "utf8")).toBe(JSON.stringify({ pid: process.ppid }));
    await writeFile(legacy, JSON.stringify({ pid: 2_000_000_000 }));
    const server = await startOfficeServer(options);
    expect(await readFile(legacy, "utf8")).toBe(JSON.stringify({ pid: process.pid }));
    await server.close();
    await expect(readFile(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  it("reads stdin only after an asynchronous protection check, so a bootstrap written and closed at once still starts", async () => {
    const repo = makeRepo(); repos.push(repo);
    const stdin = new PassThrough();
    stdin.end(`${JSON.stringify({ credential })}\n`);
    const office = await runPostOffice({ cwd: repo.dir, roster, live: true, channelFactory: factory, startTimeOf: stamps, onShutdown: () => {} },
      { stdin, protect: () => new Promise((done) => setTimeout(() => done("memory protection: Yama ptrace_scope 1"), 50)) });
    expect(office).toBeDefined();
    servers.push(office!);
  }, 20_000);

  it("reports 1,000 refused requests once in full, then once a minute with the count, on a fake clock", async () => {
    const timers: (() => void)[] = [];
    const logged: Record<string, unknown>[] = [];
    const { server, events } = await setup(undefined, undefined, { log: (record) => { logged.push(record); }, refusalTimer: (fn) => { timers.push(fn); return () => {}; } });
    const refuse = (n: number) => Promise.all(Array.from({ length: n }, () => fetch(`${server.url}/command`, { method: "POST", headers: { Authorization: `Bearer ${"cd".repeat(32)}` }, body: "{}" }).then((r) => r.status)));
    const counts = () => logged.filter((r) => r.type === "command_refused").map((r) => (r.data as { count: number }).count);
    for (let i = 0; i < 20; i++) expect((await refuse(50)).every((status) => status === 401)).toBe(true);
    expect(events.filter((event) => event.type === "command_refused")).toHaveLength(1);
    expect(counts()).toEqual([]);
    timers.shift()!();
    expect(counts()).toEqual([999]);
    await refuse(2);
    timers.shift()!();
    expect(counts()).toEqual([999, 2]);
    timers.shift()!();
    expect(counts()).toEqual([999, 2]);
    await refuse(1);
    expect(events.filter((event) => event.type === "command_refused")).toHaveLength(2);
    expect(JSON.stringify([events, logged])).not.toContain(credential);
  }, 60_000);

  windowsOnly("shutdown settles an active native turn as interrupted, reports and discards its read-only edit and closes stalled request bodies", async () => {
    const { repo, server, events } = await setup();
    const opened = await (await command(server, { action: "open", soldier: "scout" })).json() as { result: { cwd: string } };
    const pending = command(server, { action: "send", soldier: "scout", text: "partial" });
    await until(() => events.some((event) => event.type === "tool_call"));
    const url = new URL(server.url);
    const socket = connect({ host: url.hostname, port: Number(url.port) }); sockets.push(socket);
    socket.on("error", () => {});
    await new Promise<void>((done) => socket.once("connect", done));
    socket.write(`POST /command HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${credential}\r\nContent-Length: 999\r\n\r\n{`);
    await server.close();
    const response = await pending;
    const result = await response.json() as { result: { status: string } };
    // MSG-4: a turn the post office's shutdown cut short ends interrupted.
    expect(result.result.status).toBe("interrupted");
    // WSP-11: the read-only snapshot's edit is a read-violation, reported, and not kept.
    expect(events.find((event) => event.type === "read_violation")?.data).toMatchObject({ files: ["partial.txt"] });
    await expect(readFile(join(opened.result.cwd, "partial.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(events.some((event) => event.type === "closed" && event.soldier === "scout")).toBe(true);
    expect(events.filter((event) => event.type === "guard")).toHaveLength(1);
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);
});

describe("the SES-4 handoff card over the server (review 307 C1, review 315 C1, M4-AC2)", () => {
  const SUMMARY = "working on: x\ndone: y\ndecided: z\nfiles: a.ts\nopen: none";
  /** A claude channel whose first turn crosses a 100k line and whose handoff request answers with SUMMARY; later turns reply. */
  const crossing = (): ChannelFactory => {
    let turns = 0;
    return (channel) => ({
      async send(text: string) {
        if (turns++ === 0) for (const event of [{ type: "raw", data: { type: "assistant", parent_tool_use_id: null, message: { id: "msg_A" } } }, { type: "usage", data: { scope: "main", contextTokens: 120_000, raw: {} } }] as ChannelEvent[]) channel.onEvent(event);
        return { status: "completed", text: /handoff summary/.test(text) ? SUMMARY : `reply to ${text}`, refusal: false };
      },
      async interrupt() {}, async respondApproval() {}, async close() {},
    });
  };
  const card = async (server: OfficeServer) => (await (await command(server, { action: "handoff", soldier: "scout" })).json() as { result: { state: string; held: number; choices: string[] } | null }).result;

  it.each([
    ["a", { choice: "accept" }, SUMMARY],
    ["e", { choice: "edit", summary: "owner's own summary" }, "owner's own summary"],
    ["g", { choice: "keep going" }, undefined],
  ] as const)("the War Table's office holds a /send past the line for the card, then answers after %s", async (_key, choice, summary) => {
    // Review 315 C1: only the War Table's bootstrap asks for the hold.
    const launcher = bootstrapLease({ credential, mode: "live", handoffHold: true });
    expect(launcher).toEqual({ live: true, handoffHold: true });
    const { server, events } = await setup(undefined, undefined, { ...launcher, channelFactory: crossing(), handoffAt: { scout: 100_000 } });
    expect(await card(server)).toBeNull();
    expect((await command(server, { action: "send", soldier: "scout", text: "look" })).status).toBe(200);
    let answered = false;
    const next = command(server, { action: "send", soldier: "scout", text: "next" }).then((response) => { answered = true; return response; });
    await until(async () => (await card(server))?.state === "handoff ready", { what: "handoff ready" });
    expect(await card(server)).toMatchObject({ held: 1, choices: ["accept", "edit", "keep going"] });
    expect(answered).toBe(false);
    expect((await command(server, { action: "handoff_choice", soldier: "scout", choice: "later" })).status).toBe(400);
    expect((await command(server, { action: "handoff_choice", soldier: "scout", ...choice })).status).toBe(200);
    const reply = await next;
    expect(reply.status).toBe(200);
    expect(((await reply.json()) as { result: { text: string } }).result.text).toBe("reply to next");
    expect(await card(server)).toBeNull();
    const opened = events.filter((event) => event.type === "opened").length;
    expect(opened).toBe(summary === undefined ? 1 : 2);
  }, 30_000);

  // Review 315 C1: the mod and `sa live` have no handoff command, so their office never holds a /send.
  it.each([
    ["the mod", { session: "army" }, bootstrapLease({ credential, mode: "mod", lease: { session: "army" } })],
    ["`sa live`", undefined, bootstrapLease({ credential, mode: "live" })],
  ])("%s's office answers a /send past the line, and the next one too", async (_name, lease, launcher) => {
    const { server } = await setup(lease, undefined, { ...launcher, channelFactory: crossing(), handoffAt: { scout: 100_000 } });
    expect((await command(server, { action: "send", soldier: "scout", text: "look" })).status).toBe(200);
    expect((await command(server, { action: "send", soldier: "scout", text: "next" })).status).toBe(200);
    expect(server.office.meter("scout")).toMatchObject({ contextTokens: 120_000, handoffLine: 100_000 });
    expect(await card(server)).toBeNull();
  }, 30_000);

  it("only a `live` bootstrap may ask for the hold, and only with true", () => {
    expect(() => bootstrapLease({ credential, mode: "mod", lease: { session: "army" }, handoffHold: true })).toThrow(/no handoff command/);
    expect(() => bootstrapLease({ credential, mode: "live", handoffHold: "yes" })).toThrow(/only be true/);
  });
});
