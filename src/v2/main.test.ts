import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { runPostOffice } from "./main.js";
import { watchStarter, type StarterWatchOptions } from "./watch.js";
import type { OfficeServer } from "./server.js";
import type { StartTimeOf } from "./lock.js";
import { credential, factory, roster } from "./fixture-main.testutil.js";

const servers: OfficeServer[] = [];
const repos: ReturnType<typeof makeRepo>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => {})));
  for (const repo of repos.splice(0)) repo.cleanup();
  process.exitCode = undefined;
});

/** Starts the normal entry point with Claude Code's pid 777 in the bootstrap, and hands back what the watch was given. */
async function start(table: StartTimeOf, watch: (options: StarterWatchOptions) => { stop(): void }) {
  const repo = makeRepo(); repos.push(repo);
  const stdin = new PassThrough();
  stdin.end(`${JSON.stringify({ credential, starter: 777 })}\n`);
  const office = await runPostOffice({ cwd: repo.dir, roster, live: true, channelFactory: factory, startTimeOf: table, onShutdown: () => {} },
    { stdin, protect: async () => "memory protection: none", watch });
  expect(office).toBeDefined();
  servers.push(office!);
  return { repo, office: office! };
}

describe("runPostOffice's starter (PO-1, PO-7)", () => {
  it("#133 C2: one starter identity reaches the lock and the watch, and a failed probe shuts nothing down", async () => {
    let failing = false;
    const table: StartTimeOf = async (pid) => {
      if (pid === 777) { if (failing) throw new Error("the start time of pid 777 is unavailable"); return "77"; }
      return pid === process.pid ? "1000" : null;
    };
    let seen: StarterWatchOptions | undefined;
    let tick: (() => void) | undefined;
    const { repo, office } = await start(table, (options) => {
      seen = options;
      return watchStarter({ ...options, alive: () => true, stampEvery: 1, timer: { every(_ms, fn) { tick = fn; return () => { tick = undefined; }; } } });
    });
    const lock = JSON.parse(await readFile(join(repo.dir, ".shadow", "v2", "lock", "1.lock"), "utf8")) as { starter: unknown };
    expect(lock.starter).toEqual({ pid: 777, startTime: "77" });
    expect(seen).toMatchObject({ pid: 777, startTime: "77" });
    failing = true;
    for (let i = 0; i < 3; i++) { tick?.(); await new Promise((done) => setImmediate(done)); }
    expect(tick).toBeDefined();
    const army = await fetch(`${office.url}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}` }, body: JSON.stringify({ action: "army" }) });
    expect(army.status).toBe(200);
    expect(process.exitCode).toBeUndefined();
  }, 20_000);

  it("#133 C4: a watch-triggered shutdown records its reason and time and exits 12", async () => {
    const table: StartTimeOf = async (pid) => pid === 777 ? "77" : pid === process.pid ? "1000" : null;
    let ended: ((why: "ended" | "pid reused") => void) | undefined;
    const { repo, office } = await start(table, (options) => { ended = options.onEnded; return { stop() {} }; });
    const before = Date.now();
    ended!("ended");
    await office.close();
    await new Promise((done) => setImmediate(done));
    expect(process.exitCode).toBe(12);
    const lines = (await readFile(join(repo.dir, ".shadow", "v2", "logs", "post-office.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { type: string; data?: { reason?: string; at?: string } });
    const shutdown = lines.find((line) => line.type === "shutdown");
    expect(shutdown?.data?.reason).toBe("the process that started it ended");
    expect(Date.parse(shutdown!.data!.at!)).toBeGreaterThanOrEqual(before - 1000);
    expect(lines.findIndex((line) => line.type === "shutdown")).toBeLessThan(lines.findIndex((line) => line.type === "closed"));
  }, 20_000);
});
