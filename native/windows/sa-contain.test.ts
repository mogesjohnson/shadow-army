// The Windows guardian (native/windows/sa-contain.ps1 and SaContain.dll): PO-9, PO-10, PO-19.
// Built by scripts/build-native-windows.mjs. Not tested: off Windows, or without the .NET SDK, the
// live tests skip (D-34); the build script's pure parts run everywhere.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkFolders, creationTimes, watchProcess } from "../../src/v2/contain/windowsOps.js";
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

// Windows PowerShell 5.1 can't load its own modules from PowerShell 7's module path, which a pwsh terminal passes down.
const psEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
const run = (args: string[], options: { command?: string; input?: string } = {}) => spawnSync(powershell, options.command
  ? ["-NoProfile", "-NonInteractive", "-Command", options.command]
  : ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args], { encoding: "utf8", input: options.input ?? "", env: psEnv });
/** A probe's output; a probe that fails throws with its standard error, never reads as an empty answer. */
const probe = (command: string) => {
  const result = run([], { command });
  if (result.status !== 0) throw new Error(`probe failed (${result.status}): ${result.stderr}`);
  return result.stdout.trim();
};
/** The script's folders operation, run directly, its lines parsed. */
const folderLines = (folders: unknown) => run([], { input: `${JSON.stringify({ op: "folders", folders })}\n` }).stdout.trim().split("\n").map((line) => JSON.parse(line));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** "read" when this user's process can read the pid's main module (PROCESS_VM_READ), "denied" when its DACL refuses: Windows PowerShell's MainModule is then null. */
const moduleOf = (pid: number) => run([], { command: `try { if ([Diagnostics.Process]::GetProcessById(${pid}).MainModule) { 'read' } else { 'denied' } } catch { 'denied' }` }).stdout.trim();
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
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "guard"], { stdio: "pipe", windowsHide: true, env: psEnv });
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
    // PO-3: the guardian shields itself before it makes the job.
    expect(started.protection).toEqual({ process: true, threads: expect.any(Number), open: 0 });
    expect(started.protection.threads).toBeGreaterThan(0);
    expect(moduleOf(g.child.pid!)).toBe("denied");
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
    g.child.kill(); // TerminateProcess on the spawn handle: taskkill asks for more than the shielded guardian grants (PO-3).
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

  it("dacl: shields the process that started the script, which then can't undo it, and still reads and ends (PO-3)", async () => {
    // A stand-in post office: it runs the op twice, prints both lines, and idles.
    const runner = `const run = () => require("child_process").spawnSync(process.argv[1], ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", process.argv[2]], { input: '{"op":"dacl"}\\n', encoding: "utf8" }).stdout;
process.stdout.write(run() + run()); setInterval(() => {}, 1000);`;
    const office = spawn(process.execPath, ["-e", runner, powershell, script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: psEnv });
    try {
      expect(moduleOf(process.pid)).toBe("read"); // The probe reads an unshielded process.
      let out = "";
      office.stdout.on("data", (chunk) => { out += chunk.toString(); });
      expect(await until(() => out.split("\n").length > 2, 30_000)).toBe(true);
      const [first, second] = out.trim().split("\n").map((line) => JSON.parse(line));
      expect(first).toEqual({ process: true, threads: expect.any(Number), open: 0 });
      expect(first.threads).toBeGreaterThan(0);
      // OWNER RIGHTS took the user's WRITE_DAC away: the second run can set neither DACL.
      expect(second).toEqual({ process: false, threads: 0, open: expect.any(Number), reason: expect.any(String) });
      expect(moduleOf(office.pid!)).toBe("denied");
      expect((await creationTimes(ops, [office.pid!])).get(office.pid!)).toMatch(/^[1-9]\d+$/);
      // The manual stop sa-contain.ps1 documents: a handle with PROCESS_TERMINATE alone, which the shield grants.
      expect(run([], { command: `taskkill /F /PID ${office.pid}; exit $LASTEXITCODE` }).status).not.toBe(0);
      const end = exited(office);
      probe(`[Diagnostics.Process]::GetProcessById(${office.pid}).Kill()`);
      await end;
      expect((await creationTimes(ops, [office.pid!])).get(office.pid!)).toBeNull(); // process.kill(pid, 0) is refused, not a test.
    } finally { office.kill(); }
  });

  describe("folders (PO-5)", () => {
    let base = "";
    let user = "";
    const sddl = (path: string) => probe(`(Get-Acl -LiteralPath '${path}').Sddl`);
    // Owned by this user, protected, and exactly the user, SYSTEM and Administrators with full control, in Windows' own order.
    const narrow = () => new RegExp(`^O:${user}G:[^D]+D:PA?I?(?=.*\\(A;OICI;FA;;;SY\\))(?=.*\\(A;OICI;FA;;;BA\\))(?=.*\\(A;OICI;FA;;;${user}\\))(\\(A;OICI;FA;;;[^)]+\\)){3}$`);
    const result = (path: string, rest: object = {}) => ({ path, ownedByUser: true, reparsePoint: false, created: false, narrowed: false, ...rest });
    beforeAll(() => { user = probe("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"); });
    beforeEach(() => { base = mkdtempSync(join(tmpdir(), "sa-folders-")); });
    afterEach(() => { rmSync(base, { recursive: true, force: true }); });

    it("creates and narrows when every folder passes, then has nothing left to do", async () => {
      const [made, wide, after] = ["made", "wide", "after"].map((name) => join(base, name)) as [string, string, string];
      mkdirSync(wide); // It inherits the temp folder's entries.
      expect(await checkFolders(ops, [{ path: made, create: true }, { path: wide, create: false }])).toEqual([result(made, { created: true }), result(wide, { narrowed: true })]);
      expect(sddl(made)).toMatch(narrow());
      expect(sddl(wide)).toMatch(narrow());
      const again = await checkFolders(ops, [{ path: made, create: true }, { path: wide, create: false }]);
      expect(again.map((r) => [r.created, r.narrowed])).toEqual([[false, false], [false, false]]);
      expect(folderLines([{ path: after, create: false }])).toEqual([{ ...result(after, { ownedByUser: false }), exists: false }]);
    });

    it("a junction anywhere in the batch means nothing is created or narrowed, before or after it", async () => {
      const v2 = join(base, "v2"), logs = join(v2, "logs"), trees = join(v2, "trees"), made = join(v2, "made"), target = join(base, "target");
      mkdirSync(trees, { recursive: true });
      mkdirSync(target);
      writeFileSync(join(target, "old.log"), "kept\n");
      symlinkSync(target, logs, "junction");
      const before = [v2, trees, target, join(target, "old.log")].map(sddl);
      const results = await checkFolders(ops, [{ path: v2, create: false }, { path: logs, create: true }, { path: trees, create: true }, { path: made, create: true }]);
      expect(results).toEqual([result(v2), result(logs, { reparsePoint: true }), result(trees), result(made, { ownedByUser: false, exists: false })]);
      expect(existsSync(made)).toBe(false);
      expect([v2, trees, target, join(target, "old.log")].map(sddl)).toEqual(before);
    });

    it("narrowing a folder leaves what is already inside it as it was (no propagation)", async () => {
      const v2 = join(base, "v2"), logs = join(v2, "logs"), old = join(v2, "old.log"), inner = join(logs, "inner");
      mkdirSync(inner, { recursive: true });
      writeFileSync(old, "kept\n");
      const before = [old, inner].map(sddl);
      expect(await checkFolders(ops, [{ path: v2, create: false }, { path: logs, create: false }])).toEqual([result(v2, { narrowed: true }), result(logs, { narrowed: true })]);
      expect([old, inner].map(sddl)).toEqual(before);
    });

    it("a folder reached through a junction above it is a reparse point, and device paths are refused", async () => {
      const real = join(base, "real"), up = join(base, "up");
      mkdirSync(join(real, "inner"), { recursive: true });
      symlinkSync(real, up, "junction");
      const before = sddl(join(real, "inner"));
      const [line] = folderLines([{ path: join(up, "inner"), create: false }]);
      expect(line).toMatchObject({ path: join(up, "inner"), reparsePoint: true, narrowed: false, reason: expect.stringContaining(join(real, "inner")) });
      expect(sddl(join(real, "inner"))).toBe(before);
      for (const path of [`\\\\?\\${base}`, `\\\\.\\${base}`, "C:relative", "\\rooted"]) {
        expect(folderLines([{ path, create: true }])).toEqual([{ error: expect.stringContaining("not a folder request") }]);
      }
    });

    it("a missing folder under a junction is refused in the dry pass: nothing in the batch is created", () => {
      const real = join(base, "real"), up = join(base, "up"), first = join(base, "first"), shadow = join(up, ".shadow");
      mkdirSync(real);
      symlinkSync(real, up, "junction");
      const lines = folderLines([{ path: first, create: true }, { path: shadow, create: true }]);
      expect(lines).toEqual([
        { ...result(first, { ownedByUser: false }), exists: false },
        { ...result(shadow, { ownedByUser: false, reparsePoint: true }), exists: false, reason: expect.stringContaining(up) },
      ]);
      expect([existsSync(first), existsSync(join(real, ".shadow"))]).toEqual([false, false]);
    });

    it("a folder that can't be read is its own line, after the lines before it", () => {
      const v2 = join(base, "v2"), file = join(base, "file");
      mkdirSync(v2);
      writeFileSync(file, "");
      const lines = folderLines([{ path: v2, create: false }, { path: file, create: false }, { path: join(base, "later"), create: true }]);
      expect(lines).toEqual([result(v2), { ...result(file, { ownedByUser: false }), error: expect.stringContaining("is not a folder") }, { ...result(join(base, "later"), { ownedByUser: false }), exists: false }]);
      expect(existsSync(join(base, "later"))).toBe(false);
    });
  });
});
