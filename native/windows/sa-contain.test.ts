// The Windows guardian (native/windows/sa-contain.ps1 and SaContain.dll): PO-9, PO-10, PO-19.
// Built by scripts/build-native-windows.mjs. Not tested: off Windows, or without the .NET SDK, the
// live tests skip (D-34); the build script's pure parts run everywhere.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { creationTimes, watchProcess } from "../../src/v2/contain/windowsOps.js";
// @ts-expect-error: a plain .mjs script with no declarations
import { cscFrom, compileArgs, main, OUT_DIR, peProblem } from "../../scripts/build-native-windows.mjs";

const root = join(import.meta.dirname, "..", "..");
const script = join(root, OUT_DIR, "sa-contain.ps1");
const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const live = process.platform === "win32" && spawnSync("dotnet", ["--list-sdks"]).status === 0;
let dir = "";
let cli = "";
let built = false;
const build = () => { if (!built) expect(main({ log: () => {} })).toBe(0); built = true; };

describe("build-native-windows (pure)", () => {
  it("finds the newest SDK's csc.dll and builds deterministically with the path mapped", () => {
    expect(cscFrom("9.0.321 [C:\\dotnet\\sdk]\r\n10.0.404 [C:\\dotnet\\sdk]\r\n")).toBe(join("C:\\dotnet\\sdk", "10.0.404", "Roslyn", "bincore", "csc.dll"));
    expect(cscFrom("")).toBeUndefined();
    const args = compileArgs({ csc: "csc.dll", framework: "F", out: "o.dll", cwd: "R" });
    expect(args).toEqual(expect.arrayContaining(["-deterministic+", "-pathmap:R=/_/", "-langversion:5", "-target:library", "-out:o.dll"]));
  });
  it("refuses a file that is not a .NET assembly", () => {
    expect(peProblem(Buffer.from("not a dll"))).toBe("no MZ header");
    expect(main({ platform: "linux", log: () => {} })).toBe(0);
  });
});

const run = (args: string[], options: { command?: string } = {}) => spawnSync(powershell, options.command
  ? ["-NoProfile", "-NonInteractive", "-Command", options.command]
  : ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args], { encoding: "utf8", input: "" });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check: () => boolean, ms = 10_000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return check(); };

interface Guarded { child: ChildProcessWithoutNullStreams; reports: any[]; socket: Promise<net.Socket>; out: () => string; code: Promise<number | null>; next: (kind: string) => Promise<any> }

/** Starts a guardian for the test CLI, with a loopback server that takes its connection. */
async function guard(env: Record<string, string> = {}, start: Record<string, unknown> = {}): Promise<Guarded> {
  const nonce = randomBytes(32).toString("hex");
  const reports: any[] = [];
  const waiters: Array<() => void> = [];
  let accept!: (socket: net.Socket) => void;
  const socket = new Promise<net.Socket>((done) => { accept = done; });
  const server = net.createServer((peer) => {
    let rest = "";
    peer.on("data", (chunk) => {
      rest += chunk.toString();
      for (let nl; (nl = rest.indexOf("\n")) >= 0; rest = rest.slice(nl + 1)) { reports.push(JSON.parse(rest.slice(0, nl))); waiters.splice(0).forEach((w) => w()); }
    });
    peer.on("error", () => {});
    accept(peer); server.close();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "guard"], { stdio: "pipe", windowsHide: true });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk.toString(); });
  const code = new Promise<number | null>((done) => child.on("close", (c) => { server.close(); done(c); }));
  const commandLine = `"${process.execPath}" "${cli}"`;
  child.stdin.write(`${JSON.stringify({ file: process.execPath, commandLine, cwd: dir, env: { ...process.env, ...env }, host: "127.0.0.1", port, nonce, exitGraceMs: 3000, ...start })}\n`);
  const next = async (kind: string) => {
    for (;;) {
      const found = reports.find((report) => report.kind === kind);
      if (found) return found;
      await new Promise<void>((done) => waiters.push(done));
    }
  };
  return { child, reports, socket, out: () => out, code, next };
}

describe.skipIf(!live)("sa-contain.ps1 guardian (Windows)", () => {
  beforeAll(() => {
    build();
    dir = mkdtempSync(join(tmpdir(), "sa-contain-win-"));
    cli = join(dir, "cli.js");
    // The CLI starts a detached grandchild that outlives it, echoes its standard input, and exits at EOF unless HOLD.
    writeFileSync(cli, `const g = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); g.unref();
process.stdout.write("grandchild " + g.pid + " foo=" + process.env.FOO + "\\n");
process.stdin.on("data", (d) => process.stdout.write(d));
process.stdin.on("end", () => { if (!process.env.HOLD) process.exit(7); });
setInterval(() => {}, 1000);\n`);
  });
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("refuses an unknown operation, ConstrainedLanguage mode and a missing DLL, each with its code", () => {
    const unknown = run(["bogus"]);
    expect([unknown.status, JSON.parse(unknown.stdout).reason]).toEqual([2, "unknown operation"]);
    const constrained = run([], { command: `$ExecutionContext.SessionState.LanguageMode='ConstrainedLanguage'; & '${script}' guard; exit $LASTEXITCODE` });
    expect(constrained.status).toBe(3);
    expect(JSON.parse(constrained.stdout)).toMatchObject({ kind: "refused", reason: "language mode", detail: "ConstrainedLanguage" });
    expect(typeof JSON.parse(constrained.stdout).smartAppControl).toBe("number");
    const alone = mkdtempSync(join(tmpdir(), "sa-contain-nodll-"));
    try {
      copyFileSync(script, join(alone, "sa-contain.ps1"));
      const missing = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(alone, "sa-contain.ps1"), "guard"], { encoding: "utf8", input: "" });
      expect([missing.status, JSON.parse(missing.stdout).reason]).toEqual([4, "dll load"]);
    } finally { rmSync(alone, { recursive: true, force: true }); }
  });

  it("refuses an address that is not loopback and a nonce that is not 32 bytes, before any CLI starts", async () => {
    for (const start of [{ host: "10.0.0.1" }, { nonce: "abc" }]) {
      const g = await guard({}, start);
      expect(await g.code).toBe(1);
      expect(g.reports).toEqual([]);
      expect(g.out()).toBe("");
    }
  });

  it("presents the nonce, starts the CLI in the job with its env and its own stdin, lists the tree, and on close ends it all", async () => {
    const g = await guard({ FOO: "bar" });
    const started = await g.next("started");
    expect(g.reports[0]).toEqual({ kind: "hello", nonce: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(started.creationTime).toMatch(/^[1-9]\d+$/);
    expect(started.guardian).toEqual({ pid: g.child.pid, creationTime: expect.stringMatching(/^[1-9]\d+$/) });
    expect(await until(() => /grandchild \d+ foo=bar\n/.test(g.out()))).toBe(true);
    const grandchild = Number(/grandchild (\d+)/.exec(g.out())![1]);
    g.child.stdin.write("ping\n");
    expect(await until(() => g.out().includes("ping\n"))).toBe(true);
    (await g.socket).write("list 1\n");
    const listing = await g.next("list");
    expect(listing.processes.map((p: { pid: number }) => p.pid)).toEqual(expect.arrayContaining([started.pid, grandchild]));
    g.child.stdin.end();
    (await g.socket).write("close\n");
    expect(await g.next("exited")).toEqual({ kind: "exited", code: 7 });
    await g.next("closed");
    expect(await g.code).toBe(0);
    expect(alive(grandchild)).toBe(false);
  });

  it("kill ends a CLI that ignores its EOF at once, with no grace", async () => {
    const g = await guard({ HOLD: "1" }, { exitGraceMs: 10_000 });
    const started = await g.next("started");
    (await g.socket).write("kill\n");
    const began = Date.now();
    await g.next("closed");
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(await g.next("exited")).toMatchObject({ killed: true });
    expect(await g.code).toBe(0);
    expect(alive(started.pid)).toBe(false);
  });

  it("a connection that ends after close keeps the grace: the CLI exits by itself", async () => {
    const g = await guard({}, { exitGraceMs: 10_000 });
    await g.next("started");
    g.child.stdin.end();
    (await g.socket).end("close\n");
    expect(await g.code).toBe(0);
    expect(g.reports.find((r) => r.kind === "exited")).toEqual({ kind: "exited", code: 7 });
  });

  it("a lost connection ends the tree at once (PO-10)", async () => {
    const g = await guard({ HOLD: "1" });
    await g.next("started");
    await until(() => /grandchild \d+/.test(g.out()));
    const grandchild = Number(/grandchild (\d+)/.exec(g.out())![1]);
    (await g.socket).destroy();
    expect(await g.code).toBe(0);
    expect(alive(grandchild)).toBe(false);
  });

  it("a killed guardian's job ends every process in it (kill-on-close)", async () => {
    const g = await guard({ HOLD: "1" });
    const started = await g.next("started");
    await until(() => /grandchild \d+/.test(g.out()));
    const grandchild = Number(/grandchild (\d+)/.exec(g.out())![1]);
    spawnSync("taskkill", ["/F", "/PID", String(g.child.pid)]);
    await g.code;
    expect(await until(() => !alive(grandchild) && !alive(started.pid))).toBe(true);
  });

  it("reports a CLI that dies on its own, keeps its orphan in the job, and ends it at close", async () => {
    const g = await guard();
    const started = await g.next("started");
    await until(() => /grandchild \d+/.test(g.out()));
    const grandchild = Number(/grandchild (\d+)/.exec(g.out())![1]);
    g.child.stdin.end();
    expect(await g.next("exited")).toEqual({ kind: "exited", code: 7 });
    (await g.socket).write("list 2\n");
    const listing = await g.next("list");
    expect(listing.processes.map((p: { pid: number }) => p.pid)).toEqual([grandchild]);
    expect(alive(started.pid)).toBe(false);
    (await g.socket).write("close\n");
    await g.next("closed");
    expect(alive(grandchild)).toBe(false);
    expect(await g.code).toBe(0); // the guardian has exited before afterAll removes its folder
  });
});

/** A node process that idles until killed: a stand-in for the post office's starter. */
const sleeper = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
const exited = (child: { once: (event: "exit", done: () => void) => unknown }) => new Promise<void>((done) => { child.once("exit", done); });

describe.skipIf(!live)("sa-contain.ps1 operations, through 17c's client (Windows)", () => {
  beforeAll(build);
  const ops = { script };

  it("process: each pid's creation time in order, null for a pid no process has (PO-1)", async () => {
    const gone = sleeper();
    const goneEnd = exited(gone);
    gone.kill();
    await goneEnd;
    const times = await creationTimes(ops, [process.pid, gone.pid!]);
    expect([...times.keys()]).toEqual([process.pid, gone.pid]);
    expect(times.get(process.pid)).toMatch(/^[1-9]\d+$/);
    expect(times.get(gone.pid!)).toBeNull();
    expect((await creationTimes(ops, [process.pid])).get(process.pid)).toBe(times.get(process.pid));
  });

  it("watch: reports the starter's creation time, then its end (PO-19, PO-7)", async () => {
    const starter = sleeper();
    const created = (await creationTimes(ops, [starter.pid!])).get(starter.pid!)!;
    const watch = watchProcess(ops, starter.pid!, created);
    expect(await watch.started).toBe(created);
    starter.kill();
    expect(await watch.ended).toBe("ended");
  });

  it("watch: another creation time is a reused pid, and no process is an end", async () => {
    const starter = sleeper();
    try {
      const reused = watchProcess(ops, starter.pid!, "1");
      expect(await reused.ended).toBe("pid reused");
      const gone = sleeper();
      const goneEnd = exited(gone);
      gone.kill();
      await goneEnd;
      const missing = watchProcess(ops, gone.pid!, "1");
      await expect(missing.started).rejects.toThrow(/could not be opened/);
      expect(await missing.ended).toBe("ended");
    } finally { starter.kill(); }
  });

  it("watch: stops when its standard input closes, with the starter still running", async () => {
    const starter = sleeper();
    try {
      const created = (await creationTimes(ops, [starter.pid!])).get(starter.pid!)!;
      const watch = watchProcess(ops, starter.pid!, created);
      await watch.started;
      watch.stop();
      expect(await watch.ended).toBe("script exited");
      expect(alive(starter.pid!)).toBe(true);
    } finally { starter.kill(); }
  });
});
