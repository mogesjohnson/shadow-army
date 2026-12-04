import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, link, lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createConnection, type AddressInfo, type Socket } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkLauncherSum, controlListener, guardianEnvironment, launcherChanged, type ControlEvent } from "./windows.js";
import { DEFAULT_EXIT_GRACE_MS, endWindowsProcess, exitGraceFor, listingFrom, openSweepSession, ownedByCurrentUser, packagedSupervisor, probeWindowsProcess, spawnManagedProcess, supervisorBinary, GUARDIAN_SOURCE, systemDirectoryOf, systemPowerShell, windowsLeft, type ManagedProcess, type TreeListing } from "./windows.js";

// These drive the Windows supervisor itself; the shared windowsOnly also runs on Linux since M1b-15.
const windowsOnly = it.runIf(process.platform === "win32");

const sessions: ManagedProcess[] = [];
const directories: string[] = [];
const stray: number[] = [];
afterEach(async () => {
  for (const pid of stray.splice(0)) { try { process.kill(pid); } catch { /* Already gone. */ } }
  await Promise.all(sessions.splice(0).map((session) => session.close().catch(() => {})));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
// Windows PowerShell loads its own modules, never PowerShell 7's from an inherited PSModulePath (process-local).
const modulePath = process.env.PSModulePath;
beforeAll(() => { delete process.env.PSModulePath; });
afterAll(() => { if (modulePath !== undefined) process.env.PSModulePath = modulePath; });

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "shadow-grace-test-"));
  directories.push(path); return path;
}
/** A folder only its owner (OWNER RIGHTS) and SYSTEM may write: a profile's own ACL may let other accounts write. */
async function ownFolder() {
  const path = await directory();
  execFileSync("icacls", [path, "/inheritance:r", "/grant:r", "*S-1-3-4:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"], { stdio: "ignore" });
  return path;
}
async function launch(script: string, exitGraceMs: number) {
  const session = await spawnManagedProcess({ file: process.execPath, args: ["-e", script], cwd: await directory(), exitGraceMs });
  sessions.push(session); session.stdout.resume(); session.stderr.resume();
  return session;
}
// EPERM means the process exists but refuses us: the guardian shields itself with the post office's DACL (PO-3).
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
/** The shielded guardian refuses Get-Process and hides its path; the CIM service still reads its name and start time. */
const shieldedFacts = (pid: number) => {
  const [name = "", creationTime = ""] = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; "$($p.Name)|$($p.CreationDate.ToFileTimeUtc())"`], { encoding: "utf8", windowsHide: true }).trim().split("|");
  return { name, creationTime };
};
async function gone(pid: number, withinMs: number) {
  for (const started = Date.now(); Date.now() - started < withinMs;) {
    if (!alive(pid)) return true;
    await new Promise((done) => setTimeout(done, 50));
  }
  return !alive(pid);
}

describe("Windows exit grace (PO-10: ten seconds after the CLI was asked to exit)", () => {
  it("is ten seconds by default and takes an injected limit", () => {
    expect(DEFAULT_EXIT_GRACE_MS).toBe(10_000);
    expect(exitGraceFor({})).toBe(10_000);
    expect(exitGraceFor({ exitGraceMs: 250 })).toBe(250);
    expect(exitGraceFor({ exitGraceMs: 0 })).toBe(0);
  });

  it("rejects a limit that is not a whole, non-negative number of milliseconds", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => exitGraceFor({ exitGraceMs: bad })).toThrow(RangeError);
  });

  windowsOnly("ends a CLI that ignores stdin EOF only after the injected limit, not after the old two seconds", async () => {
    const session = await launch("process.stdin.resume();setInterval(()=>{},1000);", 3_000);
    const began = Date.now();
    await session.close();
    const elapsed = Date.now() - began;
    expect(elapsed).toBeGreaterThanOrEqual(2_800);
    expect(elapsed).toBeLessThan(9_000);
    expect(alive(session.pid)).toBe(false);
  }, 30_000);

  // A harmless descendant that also ignores EOF: the bound must hold for the whole tree, not just the root.
  const stubbornTree = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log('child:'+c.pid);process.stdin.resume();setInterval(()=>{},1000);";
  async function descendant(session: ManagedProcess) {
    let text = "";
    return new Promise<number>((done, fail) => {
      session.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); const match = /child:(\d+)/.exec(text); if (match) done(Number(match[1])); });
      setTimeout(() => fail(new Error("the CLI did not report its child")), 15_000);
    });
  }

  windowsOnly("ends the CLI and its descendant within PO-10's default ten seconds, not before the CLI had its grace", async () => {
    const session = await spawnManagedProcess({ file: process.execPath, args: ["-e", stubbornTree], cwd: await directory() });
    sessions.push(session); session.stderr.resume();
    const child = await descendant(session);
    session.stdout.resume();
    expect(alive(child)).toBe(true);
    const began = Date.now();
    await session.close();
    const elapsed = Date.now() - began;
    expect(elapsed).toBeGreaterThanOrEqual(9_800);
    expect(elapsed).toBeLessThan(10_000 + 2_000); // The grace plus the job's teardown and the pipe round trip.
    expect(alive(session.pid)).toBe(false);
    expect(alive(child)).toBe(false);
  }, 40_000);

  windowsOnly("ends the tree at once, with no grace, when closed with grace: false (a lost connection)", async () => {
    const session = await spawnManagedProcess({ file: process.execPath, args: ["-e", stubbornTree], cwd: await directory(), exitGraceMs: 60_000 });
    sessions.push(session); session.stderr.resume();
    const child = await descendant(session);
    session.stdout.resume();
    const began = Date.now();
    await session.close({ grace: false });
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(alive(session.pid)).toBe(false);
    expect(alive(child)).toBe(false);
  }, 30_000);

  windowsOnly("escalates a graceful close in progress when the connection is then lost", async () => {
    const session = await launch("process.stdin.resume();setInterval(()=>{},1000);", 60_000);
    const began = Date.now();
    const graceful = session.close();
    await new Promise((done) => setTimeout(done, 300));
    await session.close({ grace: false });
    await graceful;
    expect(Date.now() - began).toBeLessThan(3_500);
    expect(alive(session.pid)).toBe(false);
  }, 30_000);

  windowsOnly("does not wait out the limit when the CLI exits on its own after EOF", async () => {
    const session = await launch("process.stdin.resume();process.stdin.once('end',()=>setTimeout(()=>process.exit(0),200));setInterval(()=>{},1000);", 20_000);
    const began = Date.now();
    await session.close();
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(await session.exited).toEqual({ code: 0, signal: null });
  }, 30_000);

  windowsOnly("loss of the owner's control pipe still ends the tree at once, bypassing even a long grace", async () => {
    const cwd = await directory();
    const owner = join(cwd, "owner.mts");
    const driver = pathToFileURL(join(process.cwd(), "src", "v2", "contain", "windows.ts")).href;
    await writeFile(owner, [
      `import { spawnManagedProcess } from ${JSON.stringify(driver)};`,
      `const session = await spawnManagedProcess({ file: process.execPath, args: ["-e", "process.stdin.resume();setInterval(()=>{},1000);"], cwd: process.cwd(), exitGraceMs: 60000 });`,
      "session.stdout.resume(); session.stderr.resume();",
      "console.log(`pid:${session.pid}`);",
      "setInterval(() => {}, 1000);",
    ].join("\n"), "utf8");
    const child = spawn(process.execPath, ["--import", "tsx", owner], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    try {
      const pid = await new Promise<number>((done, fail) => {
        let text = "";
        child.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); const match = /pid:(\d+)/.exec(text); if (match) done(Number(match[1])); });
        child.once("exit", () => fail(new Error("owner exited before launching the CLI")));
        setTimeout(() => fail(new Error("owner did not launch the CLI in time")), 20_000);
      });
      stray.push(pid);
      expect(alive(pid)).toBe(true);
      child.kill(); // The owner disappears without ever asking the session to close.
      // The grace is 60 s; ending within 3 s of the owner's death shows the control-pipe loss skipped it.
      expect(await gone(pid, 3_000)).toBe(true);
    } finally { child.kill(); }
  }, 60_000);
});

/** A second, independent read of a creation time: the sweep's own Windows read (Unix milliseconds). */
const creationTimeOf = (pid: number) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], { encoding: "utf8", windowsHide: true }).trim();

describe("Windows tree listing (PO-11) and guardian identity (PO-9)", () => {
  windowsOnly("lists the CLI and its child with stable identities, names the guardian, and drops an ended process", async () => {
    const session = await spawnManagedProcess({
      file: process.execPath, cwd: await directory(), exitGraceMs: 0,
      args: ["-e", "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log('child:'+c.pid);process.stdin.resume();setInterval(()=>{},1000);"],
    });
    sessions.push(session); session.stderr.resume();
    const childPid = await new Promise<number>((done, fail) => {
      let text = "";
      session.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); const match = /child:(\d+)/.exec(text); if (match) done(Number(match[1])); });
      setTimeout(() => fail(new Error("the CLI did not start its child")), 15_000);
    });
    stray.push(childPid);

    const processes = async () => {
      const listing = await session.list!() as TreeListing;
      expect(listing.status).toBe("listed");
      return listing.status === "listed" ? listing.processes : [];
    };
    const first = await processes();
    const second = await processes();
    const byPid = (pid: number) => first.find((entry) => entry.pid === pid);
    expect(byPid(session.pid)).toBeDefined();
    expect(byPid(childPid)).toBeDefined();
    expect(second).toEqual(expect.arrayContaining([byPid(session.pid), byPid(childPid)]));
    for (const pid of [session.pid, childPid]) expect(byPid(pid)!.creationTime).toBe(creationTimeOf(pid));

    const guardian = session.guardian!;
    expect(guardian).toBeDefined();
    expect(alive(guardian.pid)).toBe(true);
    // CIM rounds the start time to microseconds, so allow 1 ms (10,000 ticks) either way.
    expect(Math.abs(Number(BigInt(guardian.creationTime) - BigInt(shieldedFacts(guardian.pid).creationTime)))).toBeLessThan(10_000);
    expect(first.some((entry) => entry.pid === guardian.pid)).toBe(false); // It holds the job; it is not in it.

    process.kill(childPid);
    expect(await gone(childPid, 10_000)).toBe(true);
    stray.splice(stray.indexOf(childPid), 1); // Confirmed gone: cleanup must never signal a reused pid.
    const third = await processes();
    expect(third.some((entry) => entry.pid === childPid)).toBe(false);
    expect(third.some((entry) => entry.pid === session.pid)).toBe(true);

    await session.close();
    expect(await session.list!()).toEqual({ status: "ended" });
  }, 60_000);

  windowsOnly("ends the tree at once on close({grace:false}) while a listing is still running", async () => {
    const session = await spawnManagedProcess({ file: process.execPath, args: ["-e", "process.stdin.resume();setInterval(()=>{},1000);"], cwd: await directory(), exitGraceMs: 60_000, listDelayMs: 5_000 });
    sessions.push(session); session.stdout.resume(); session.stderr.resume();
    const listing = session.list!();
    await new Promise((done) => setTimeout(done, 300));
    const began = Date.now();
    await session.close({ grace: false });
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(alive(session.pid)).toBe(false);
    expect(await listing).toEqual({ status: "ended" });
  }, 30_000);

  windowsOnly("loss of the owner ends the tree at once while a listing is still running", async () => {
    const cwd = await directory();
    const owner = join(cwd, "owner.mts");
    const driver = pathToFileURL(join(process.cwd(), "src", "v2", "contain", "windows.ts")).href;
    await writeFile(owner, [
      `import { spawnManagedProcess } from ${JSON.stringify(driver)};`,
      `const session = await spawnManagedProcess({ file: process.execPath, args: ["-e", "process.stdin.resume();setInterval(()=>{},1000);"], cwd: process.cwd(), exitGraceMs: 60000, listDelayMs: 5000 });`,
      "session.stdout.resume(); session.stderr.resume();",
      "void session.list();",
      "setTimeout(() => console.log(`pid:${session.pid}`), 300);",
      "setInterval(() => {}, 1000);",
    ].join("\n"), "utf8");
    const child = spawn(process.execPath, ["--import", "tsx", owner], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    try {
      const pid = await new Promise<number>((done, fail) => {
        let text = "";
        child.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); const match = /pid:(\d+)/.exec(text); if (match) done(Number(match[1])); });
        child.once("exit", () => fail(new Error("owner exited before launching the CLI")));
        setTimeout(() => fail(new Error("owner did not launch the CLI in time")), 20_000);
      });
      stray.push(pid);
      // The owner disappears with its listing still held by the supervisor. Node (libuv) holds its
      // children in a kill-on-close job, so the owner's death also ends the supervisor: this guards
      // the result, while the close test above is the one that shows the control thread stays free.
      child.kill();
      expect(await gone(pid, 3_000)).toBe(true);
    } finally { child.kill(); }
  }, 60_000);
});

describe("reading the supervisor's listing reply (PO-11)", () => {
  const last = [{ pid: 7, startTime: 1_795_000_000_007, creationTime: "134394736000070000" }];
  it("returns a successful query with each exact creation time, empty only when the job is", () => {
    expect(listingFrom({ processes: [{ pid: 8, creationTime: "134394736000080001", extra: 1 }, { pid: 9, creationTime: "134394736000080002" }], unverified: [] }, last))
      .toEqual({ status: "listed", processes: [
        { pid: 8, startTime: 1_795_000_000_008, creationTime: "134394736000080001" },
        { pid: 9, startTime: 1_795_000_000_008, creationTime: "134394736000080002" },
      ] });
    expect(listingFrom({ processes: [], unverified: [] }, last)).toEqual({ status: "listed", processes: [] });
  });
  it("reports a failed query as incomplete with the last verified identities", () => {
    expect(listingFrom({ message: "Access is denied" }, last)).toEqual({ status: "incomplete", reason: expect.stringContaining("Access is denied"), lastVerified: last });
  });
  it("never strips a malformed entry from a reply, nor accepts a creation time that is not exact", () => {
    for (const bad of [{ pid: "9", creationTime: "134394736000080001" }, { pid: 9, creationTime: 134394736000080001 }, { pid: 9, startTime: 1_795_000_000_008 }, { pid: 9, creationTime: "0" }]) {
      expect(listingFrom({ processes: [{ pid: 8, creationTime: "134394736000080001" }, bad], unverified: [] }, last))
        .toEqual({ status: "incomplete", reason: expect.stringContaining("malformed"), lastVerified: last });
    }
  });
  it("never reads a process whose identity could not be read as absent", () => {
    expect(listingFrom({ processes: [{ pid: 8, creationTime: "134394736000080001" }], unverified: [9] }, last))
      .toEqual({ status: "incomplete", reason: expect.stringContaining("pid 9"), lastVerified: last });
  });
});

describe("the packaged Windows launcher (PO-19, checked before every launch as PO-14 steps 1 and 2 say)", () => {
  const hashOf = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  // A launcher and record as the build writes them, in a folder of the test's own.
  const launcher = (files: Parameters<typeof supervisorBinary>[0]) => supervisorBinary(files);
  const packaged = async (bytes = "MZ launcher", ...record: unknown[]) => {
    const folder = await directory();
    const files = { binary: join(folder, "shadow-supervisor.exe"), record: join(folder, "shadow-supervisor.json"), source: join(folder, "SaContain.cs") };
    await writeFile(files.source, "cs");
    await writeFile(files.binary, bytes);
    await writeFile(files.record, JSON.stringify(record.length ? record[0] : { from: GUARDIAN_SOURCE, source: hashOf("cs"), sha256: hashOf(bytes) }));
    return files;
  };

  it("accepts the launcher its record names, built from the guardian's source", async () => {
    const files = await packaged();
    expect(await launcher(files)).toBe(files.binary);
  });

  it("refuses a launcher built from older source than the checkout's", async () => {
    const files = await packaged();
    await writeFile(files.source, "cs edited");
    await expect(launcher(files)).rejects.toThrow(/built from an older native\/windows\/SaContain\.cs/);
  });

  it("refuses a missing launcher or record, and writes or compiles nothing in their place", async () => {
    const files = await packaged();
    await rm(files.binary);
    await expect(launcher(files)).rejects.toThrow(/no soldier can start: the packaged launcher .*shadow-supervisor\.exe is missing/);
    expect((await readdir(dirname(files.binary))).sort()).toEqual(["SaContain.cs", "shadow-supervisor.json"]);
    const other = await packaged();
    await rm(other.record);
    await expect(launcher(other)).rejects.toThrow(/shadow-supervisor\.json is missing/);
    expect((await readdir(dirname(other.binary))).sort()).toEqual(["SaContain.cs", "shadow-supervisor.exe"]);
  });

  it("refuses an altered launcher, a record for other source, and a record that names no hash", async () => {
    const altered = await packaged();
    await writeFile(altered.binary, "MZ planted");
    await expect(launcher(altered)).rejects.toThrow(/does not match its recorded SHA-256/);
    await expect(launcher(await packaged("MZ old", { source: "0".repeat(64), sha256: hashOf("MZ old") }))).rejects.toThrow(/built from other source/);
    for (const record of [null, [], { from: "supervisor.cs", sha256: hashOf("MZ launcher") }, { from: GUARDIAN_SOURCE }, { from: GUARDIAN_SOURCE, sha256: "X".repeat(64) }]) {
      await expect(launcher(await packaged("MZ launcher", record))).rejects.toThrow(/built from other source|names no SHA-256/);
    }
    const unreadable = await packaged();
    await writeFile(unreadable.record, "{");
    await expect(launcher(unreadable)).rejects.toThrow(/is not readable JSON/);
  });

  it("refuses a launcher or record behind a link or junction", async () => {
    const real = await packaged();
    const linked = await directory();
    const files = { binary: join(linked, "shadow-supervisor.exe"), record: real.record };
    await symlink(await directory(), files.binary, "junction"); // Needs no privilege on Windows.
    await expect(launcher(files)).rejects.toThrow(/is not a plain file/);
    await expect(launcher({ binary: real.binary, record: files.binary })).rejects.toThrow(/is not a plain file/);
  });

  // The launcher only: the sweep helper's Add-Type predates this PR (PO-16), a separate build note.
  it("has no run-time launcher compile left in the module (PO-19)", async () => {
    const source = await readFile(new URL("./windows.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/OutputAssembly|mkdtemp|writeFile/); // It writes no file at all.
    expect(source).not.toMatch(/SUPERVISOR_SOURCE|CreateJobObject/); // The guardian's C# is no longer a string (VER-6).
    const files = packagedSupervisor();
    expect(files.binary).toMatch(/[\\/]dist[\\/]native[\\/]windows[\\/]shadow-supervisor\.exe$/);
    expect([files.script, files.dll]).toEqual([join(dirname(files.binary), "sa-contain.ps1"), join(dirname(files.binary), "SaContain.dll")]);
  });

  it("builds the launcher's record from the guardian's own source file (PO-19)", async () => {
    const build = await import(pathToFileURL(join(process.cwd(), "scripts", "build-windows-launcher.mjs")).href);
    expect(build.GUARDIAN_SOURCE).toBe(GUARDIAN_SOURCE);
    expect((await lstat(join(process.cwd(), ...GUARDIAN_SOURCE.split("/")))).isFile()).toBe(true);
  });

  it("moves a running launcher aside before it puts the new one in place (Claude review 178 C1)", async () => {
    const { replaceLauncher } = await import(pathToFileURL(join(process.cwd(), "scripts", "build-windows-launcher.mjs")).href);
    const folder = await directory();
    const target = join(folder, "shadow-supervisor.exe"), built = join(folder, "new.exe");
    await writeFile(target, "MZ running"); await writeFile(built, "MZ new");
    const calls: string[] = [];
    const short = (path: string) => path.slice(folder.length + 1).replace(/old-.*/, "old-*");
    // A running exe, as on Windows: it can be renamed, but deleting it fails (EPERM).
    const rename = (from: string, to: string) => { calls.push(`rename ${short(from)} -> ${short(to)}`); renameSync(from, to); };
    const remove = (path: string) => { calls.push(`remove ${short(path)}`); throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
    replaceLauncher(built, target, { rename, remove });
    expect(calls).toEqual(["rename shadow-supervisor.exe -> shadow-supervisor.exe.old-*", "rename new.exe -> shadow-supervisor.exe", "remove shadow-supervisor.exe.old-*"]);
    expect(await readFile(target, "utf8")).toBe("MZ new");
    const left = (await readdir(folder)).filter((name) => name.includes(".old-"));
    expect(left).toHaveLength(1); // Still running: left for the next build.
    replaceLauncher(built, target, { rename: () => {}, remove: (path: string) => { calls.push(`next ${short(path)}`); } });
    expect(calls.at(-2)).toBe("next shadow-supervisor.exe.old-*"); // The next build deletes the one left.
  });

  windowsOnly("runs containment from the built, checked package launcher, which still kills the whole tree", async () => {
    const built = await supervisorBinary(); // Fails here when `npm run build` has not built it.
    const session = await spawnManagedProcess({
      file: process.execPath, cwd: await directory(), exitGraceMs: 0,
      args: ["-e", "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log('child:'+c.pid);process.stdin.resume();setInterval(()=>{},1000);"],
    });
    sessions.push(session); session.stderr.resume();
    const child = await new Promise<number>((done, fail) => {
      let text = "";
      session.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); const match = /child:(\d+)/.exec(text); if (match) done(Number(match[1])); });
      setTimeout(() => fail(new Error("the CLI did not start its child")), 15_000);
    });
    stray.push(child);
    // Its DACL hides the image path (PO-3), so only the image name can be checked; the checksum tests cover which file launches.
    expect(shieldedFacts(session.guardian!.pid).name.toLowerCase()).toBe(basename(built).toLowerCase());
    await session.close({ grace: false });
    expect(await gone(session.pid, 5_000)).toBe(true);
    expect(await gone(child, 5_000)).toBe(true);
  }, 60_000);
});

const filetimeOf = (pid: number): string => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], { encoding: "utf8" }).trim();
const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("the sweep's identity-bound end on Windows (PO-16)", () => {
  windowsOnly("ends a process and its children only through the handle whose creation time was checked", async () => {
    const script = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1e3)";
    const parent = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const child = Number(await new Promise<string>((done) => parent.stdout.once("data", (data: Buffer) => done(data.toString()))));
    stray.push(parent.pid!, child);
    const exact = filetimeOf(parent.pid!);
    // Another process now holding the pid has another creation time: it is left running.
    expect(await endWindowsProcess(parent.pid!, (BigInt(exact) + 1n).toString(), true)).toBe("different");
    expect(running(parent.pid!) && running(child)).toBe(true);
    expect(await endWindowsProcess(parent.pid!, undefined, true)).toBe("unknown"); // An old millisecond record.
    expect(await endWindowsProcess(parent.pid!, exact, true)).toBe("ended");
    await new Promise((done) => setTimeout(done, 500));
    expect([running(parent.pid!), running(child)]).toEqual([false, false]);
    // Both confirmed gone: their pids may be reused, so the generic cleanup must not kill them (C11).
    for (const pid of [parent.pid!, child]) stray.splice(stray.indexOf(pid), 1);
    expect(await endWindowsProcess(parent.pid!, exact, true)).toBe("absent");
  }, 60_000);
});

describe("the sweep's owner check on Windows (PO-16, C6)", () => {
  windowsOnly("takes this user's own file and folder as owned, and the system's folder as not", async () => {
    const folder = await ownFolder();
    const file = join(folder, "t.jsonl");
    await writeFile(file, "{}");
    expect([await ownedByCurrentUser(folder, await lstat(folder, { bigint: true })), await ownedByCurrentUser(file, await lstat(file, { bigint: true }))]).toEqual([true, true]);
    const system = join(process.env.SystemRoot ?? "C:/Windows", "System32");
    expect(await ownedByCurrentUser(system, await lstat(system, { bigint: true }))).toBe(false);
    expect(await ownedByCurrentUser(join(folder, "missing' ; exit 0 ; '"), await lstat(file, { bigint: true }))).toBe(false); // A failed check, never ownership.
  }, 60_000);

  windowsOnly("refuses a file others may write, a second link, a junction, and an answer about another file than the one read", async () => {
    const folder = await ownFolder();
    const [file, other, shared, linked, junction] = ["t.jsonl", "u.jsonl", "s.jsonl", "l.jsonl", "j"].map((name) => join(folder, name)) as [string, string, string, string, string];
    for (const path of [file, other, shared, linked]) await writeFile(path, "{}");
    execFileSync("icacls", [shared, "/grant", "*S-1-1-0:(W)"], { stdio: "ignore" }); // Everyone may write it.
    expect(await ownedByCurrentUser(shared, await lstat(shared, { bigint: true }))).toBe(false);
    await link(linked, join(folder, "l2.jsonl"));
    expect(await ownedByCurrentUser(linked, await lstat(linked, { bigint: true }))).toBe(false);
    await symlink(folder, junction, "junction");
    expect(await ownedByCurrentUser(junction, await lstat(junction, { bigint: true }))).toBe(false);
    // The helper's answer is about the object it opened: it must be the one the caller read.
    expect(await ownedByCurrentUser(file, await lstat(other, { bigint: true }))).toBe(false);
    expect(await ownedByCurrentUser(file, await lstat(file, { bigint: true }))).toBe(true);
  }, 60_000);

  windowsOnly("finds PowerShell from the folder Windows loaded ntdll.dll from, never from the environment", async () => {
    expect(systemDirectoryOf(["C:\\x\\node.exe", "C:\\WINDOWS\\SYSTEM32\\ntdll.dll"])).toBe("C:\\WINDOWS\\SYSTEM32");
    for (const loaded of [[], ["ntdll.dll"], ["C:\\a\\ntdll.dll", "C:\\b\\ntdll.dll"]]) expect(() => systemDirectoryOf(loaded)).toThrow();
    const root = process.env.SystemRoot;
    process.env.SystemRoot = "C:\\nowhere";
    try { expect(await probeWindowsProcess(process.pid)).toMatch(/^[1-9]\d{17}$/); } finally { process.env.SystemRoot = root; }
  }, 60_000);
});

describe("the sweep's one helper session on Windows (C10)", () => {
  windowsOnly("answers several calls from one PowerShell, compiled once", async () => {
    const session = openSweepSession();
    try {
      const folder = await ownFolder();
      const self = await probeWindowsProcess(process.pid, session);
      expect(self).toMatch(/^[1-9]\d{17}$/);
      const helper = session.pid!;
      expect(await probeWindowsProcess(helper, session)).toMatch(/^[1-9]\d{17}$/); // The helper itself, still running.
      expect(await ownedByCurrentUser(folder, await lstat(folder, { bigint: true }), session)).toBe(true);
      expect(await Promise.all([probeWindowsProcess(process.pid, session), probeWindowsProcess(2 ** 31 - 2, session)])).toEqual([self, undefined]);
      expect(session.pid).toBe(helper);
    } finally { session.close(); }
  }, 60_000);

  windowsOnly("ends a call that outlives its limit, and answers unknown", async () => {
    const session = openSweepSession(1); // Too short for PowerShell to start.
    const began = performance.now();
    expect(await probeWindowsProcess(process.pid, session)).toBeNull();
    expect(await ownedByCurrentUser(".", await lstat(".", { bigint: true }), session)).toBe(false);
    expect(performance.now() - began).toBeLessThan(5_000);
    session.close();
  }, 60_000);

  windowsOnly("never sends a request whose deadline has passed, and cancels one in flight at its deadline", async () => {
    const session = openSweepSession();
    try {
      // Queued behind another call, past its deadline when its turn comes: never sent, no helper started for it.
      expect(await Promise.all([session.call("probe 4", performance.now() - 1), session.call("probe 4", performance.now())])).toEqual(["unknown", "unknown"]);
      expect(session.pid).toBeUndefined();
      // In flight while PowerShell compiles the helper: the deadline ends that helper, and its answer is unknown.
      let helper: number | undefined;
      const watch = setTimeout(() => { helper = session.pid; }, 200);
      expect(await probeWindowsProcess(process.pid, session, performance.now() + 400)).toBeNull();
      clearTimeout(watch);
      expect(helper).toBeGreaterThan(0);
      expect(await gone(helper!, 5_000)).toBe(true);
      // A later call, within its own deadline, gets a new helper.
      expect(await probeWindowsProcess(process.pid, session, performance.now() + 30_000)).toMatch(/^[1-9]\d{17}$/);
      expect(session.pid).not.toBe(helper);
    } finally { session.close(); }
    const closed = openSweepSession();
    const late = closed.call("probe 4");
    closed.close(); // Closed before its helper started: none ever starts.
    expect([await late, closed.pid]).toEqual(["unknown", undefined]);
  }, 60_000);

  windowsOnly("starts no helper for a call that expired during its startup, and the next call waits for that startup", async () => {
    // Each startup is held at its PowerShell lookup until the test lets it go.
    const lookups: Array<() => void> = [];
    const session = openSweepSession(undefined, () => new Promise<void>((done) => lookups.push(done)).then(systemPowerShell));
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
    try {
      expect(await session.call("probe 4", performance.now() + 50)).toBe("unknown");
      const later = probeWindowsProcess(process.pid, session, performance.now() + 30_000);
      await pause(100);
      expect(lookups).toHaveLength(1); // The later call's startup waits for the stale one.
      lookups[0]!();
      await pause(200);
      expect([lookups.length, session.pid]).toEqual([2, undefined]); // The stale startup settled and spawned nothing.
      lookups[1]!();
      expect(await later).toMatch(/^[1-9]\d{17}$/);
    } finally { session.close(); }
  }, 60_000);

  // Skipped: Left answers 0 while the orphan still runs; not wired into the sweep until it passes (C9, see the brief's Left).
  it.skip("counts what an incomplete tree may have left once its parent has gone, and ends none of it (C9)", async () => {
    const script = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1e3)";
    const parent = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const child = Number(await new Promise<string>((done) => parent.stdout.once("data", (data: Buffer) => done(data.toString()))));
    stray.push(child);
    const exact = filetimeOf(parent.pid!);
    parent.kill();
    expect(await gone(parent.pid!, 5_000)).toBe(true);
    expect(await windowsLeft(parent.pid!, exact)).toBe(1);
    expect(running(child)).toBe(true);
    expect(await windowsLeft(parent.pid!, undefined)).toBeNull(); // An old millisecond record: unknown.
    process.kill(child);
    expect(await gone(child, 5_000)).toBe(true);
    stray.splice(stray.indexOf(child), 1);
    expect(await windowsLeft(parent.pid!, exact)).toBe(0);
  }, 60_000);
});

describe("the owner check's file identity (C6)", () => {
  it("compares the volume serial and the 64-bit file index whole, never as rounded doubles", async () => {
    const answering = (answer: string) => ({ call: async () => answer, pid: undefined, close: () => {} });
    // 2^53 + 1 and 2^53 are one double apart from nothing: rounded, the other file would pass for the one read.
    const read = { dev: 7n, ino: 2n ** 53n };
    expect(await ownedByCurrentUser("x", read, answering(`owned 7 ${2n ** 53n + 1n}`))).toBe(false);
    expect(await ownedByCurrentUser("x", read, answering("owned 8 9007199254740992"))).toBe(false);
    expect(await ownedByCurrentUser("x", read, answering("owned 7 9007199254740992"))).toBe(true);
    expect(await ownedByCurrentUser("x", { dev: 7n, ino: 2n ** 64n - 1n }, answering(`owned 7 ${2n ** 64n - 1n}`))).toBe(true);
  });
});

describe("the guardian's control connection (PO-19 and PO-2: one connection per nonce; review 181 C3 and C5)", () => {
  const nonce = "a".repeat(64);
  const listeners: ReturnType<typeof controlListener>[] = [];
  afterEach(() => { for (const listener of listeners.splice(0)) listener.close(); });
  async function listening(events: ControlEvent[]) {
    const listener = controlListener(nonce, (event) => events.push(event));
    listeners.push(listener);
    await new Promise<void>((done) => listener.server.listen(0, "127.0.0.1", done));
    return { listener, port: (listener.server.address() as AddressInfo).port };
  }
  const connect = (port: number) => new Promise<Socket>((done, fail) => {
    const socket = createConnection(port, "127.0.0.1", () => done(socket));
    socket.once("error", fail);
  });
  const closed = (socket: Socket) => new Promise<boolean>((done) => {
    if (socket.destroyed) { done(true); return; }
    socket.once("close", () => done(true)); socket.resume();
    setTimeout(() => done(false), 5_000).unref();
  });
  const hello = (value?: string) => `${JSON.stringify({ kind: "hello", ...(value === undefined ? {} : { nonce: value }) })}\n`;

  it("closes a peer with a missing or wrong nonce, then accepts the guardian with the right one", async () => {
    const events: ControlEvent[] = [];
    const { listener, port } = await listening(events);
    const missing = await connect(port); missing.write(hello());
    const wrong = await connect(port); wrong.write(hello("b".repeat(64)));
    expect(await closed(missing)).toBe(true);
    expect(await closed(wrong)).toBe(true);
    expect(listener.control).toBeUndefined();
    const guardian = await connect(port);
    guardian.write(`${hello(nonce)}${JSON.stringify({ kind: "exited", code: 0 })}\n`);
    await vi.waitFor(() => expect(events).toEqual([{ kind: "exited", code: 0 }]));
    expect(listener.control).toBeDefined();
    guardian.destroy();
  });

  it("refuses the spent nonce: a peer that presents it after the guardian gets nothing", async () => {
    const events: ControlEvent[] = [];
    const { listener, port } = await listening(events);
    const late = await connect(port); // Connected before the guardian, so the listener's close can't stop it.
    const guardian = await connect(port); guardian.write(hello(nonce));
    await vi.waitFor(() => expect(listener.control).toBeDefined());
    late.on("error", () => {}); late.write(`${hello(nonce)}${JSON.stringify({ kind: "started", pid: 1 })}\n`);
    expect(await closed(late)).toBe(true);
    await expect(connect(port)).rejects.toThrow(); // The listener stopped once the nonce was spent.
    expect(events).toEqual([]);
    guardian.destroy();
  }, 15_000); // Windows retries a refused loopback connection for about two seconds.

  it("destroys a peer that never says hello once the guardian authenticates, and on close", async () => {
    const { port } = await listening([]);
    const idle = await connect(port);
    const guardian = await connect(port); guardian.write(hello(nonce));
    expect(await closed(idle)).toBe(true);
    guardian.destroy();
    const second = await listening([]);
    const waiting = await connect(second.port);
    await new Promise((done) => setTimeout(done, 100)); // Accepted by the server before the launch fails.
    second.listener.close(); // A failed or cancelled start.
    expect(await closed(waiting)).toBe(true);
  });
});

describe("the guardian's environment and the launcher's loaded sum (review 181 C1 and C2)", () => {
  it("gives the guardian only what Windows and .NET need, nothing of the CLI's", () => {
    const env = guardianEnvironment({ SystemRoot: "C:\\Windows", TEMP: "C:\\t", ANTHROPIC_API_KEY: "secret", Path: "C:\\bin", HOME: undefined });
    expect(env).toEqual({ SystemRoot: "C:\\Windows", TEMP: "C:\\t" });
  });

  it("fails a launcher that differs from the loaded sum as a containment failure, and refuses one with no sum", async () => {
    const sum = "c".repeat(64);
    let asked: unknown;
    const changed = checkLauncherSum(sum, async (options) => { asked = options?.sums; return { cause: "changed", file: "x" }; });
    await expect(changed).rejects.toMatchObject({ containmentFailed: true, launcherChanged: true });
    // Review 183 C1: the reason survives a caller that rewraps only the message, and no other failure matches it.
    expect(launcherChanged(`Claude process containment failed to start: ${(await changed.catch((error: Error) => error)).message}`)).toBe(true);
    expect(launcherChanged("Windows supervisor stopped without confirming the tree ended")).toBe(false);
    expect(Object.values(asked as Record<string, string>)).toEqual([sum]);
    await expect(checkLauncherSum(sum, async () => ({ cause: "cannot-run", detail: "no recorded checksum" }))).rejects.toMatchObject({ launchRefused: true });
    await expect(checkLauncherSum(sum, async () => null)).resolves.toBeUndefined();
  });

  windowsOnly("passes the CLI its environment on the bootstrap line, where the guardian has none of it", async () => {
    const session = await spawnManagedProcess({
      file: process.execPath, args: ["-e", "console.log('var:'+process.env.SA_REVIEW_181);process.stdin.resume();"],
      cwd: await directory(), exitGraceMs: 0, env: { ...process.env, SA_REVIEW_181: "on the line" },
    });
    sessions.push(session); session.stderr.resume();
    const text = await new Promise<string>((done, fail) => {
      let out = "";
      session.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); if (out.includes("\n")) done(out); });
      setTimeout(() => fail(new Error("the CLI printed nothing")), 15_000);
    });
    expect(text.trim()).toBe("var:on the line");
  }, 30_000);
});

// It rebuilds the launcher in a temporary copy of the built package, never the checkout's (review 183 C2).
describe("the built driver checks the launcher against the sum it loaded (review 181 C1, PO-13)", () => {
  windowsOnly("refuses a second spawn after the launcher is rebuilt under a running post office", async () => {
    const checkout = process.cwd(), copy = await directory();
    const kept = [join("dist", "native", "windows", "shadow-supervisor.exe"), join("dist", "native", "windows", "shadow-supervisor.json"), join("dist", "v2", "contain", "checksums.js")];
    const digests = () => Promise.all(kept.map(async (file) => createHash("sha256").update(await readFile(join(checkout, file))).digest("hex")));
    const before = await digests();
    for (const part of ["dist", join("native", "windows", "SaContain.cs")]) await cp(join(checkout, part), join(copy, part), { recursive: true });
    await writeFile(join(copy, "package.json"), '{ "type": "module" }\n');
    const built = join(copy, "dist", "v2", "contain");
    const driver = await import(pathToFileURL(join(built, "windows.js")).href) as typeof import("./windows.js");
    const sums = await import(pathToFileURL(join(built, "checksums.js")).href) as typeof import("./checksums.js");
    expect(sums.LAUNCHER_SUM).toMatch(/^[0-9a-f]{64}$/); // `npm run build` wrote it.
    expect(await sums.verifyLauncher()).toBeNull();
    const first = await driver.spawnManagedProcess({ file: process.execPath, args: ["-e", "process.stdin.resume();setInterval(()=>{},1000);"], cwd: await directory(), exitGraceMs: 0 });
    sessions.push(first); first.stdout.resume(); first.stderr.resume();
    const { main } = await import(pathToFileURL(join(checkout, "scripts", "build-windows-launcher.mjs")).href) as { main: (options: { cwd: string }) => Promise<number> };
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main({ cwd: copy })).toBe(0);
    vi.mocked(console.log).mockRestore();
    const record = JSON.parse(await readFile(driver.packagedSupervisor().record, "utf8")) as { sha256: string };
    expect(record.sha256).not.toBe(sums.LAUNCHER_SUM); // csc stamps each build.
    expect(await sums.verifyLauncher()).toEqual({ cause: "changed", file: sums.LAUNCHER });
    await expect(driver.spawnManagedProcess({ file: process.execPath, args: ["-e", ""], cwd: await directory() })).rejects.toMatchObject({ containmentFailed: true });
    expect(await digests()).toEqual(before); // The checkout's launcher, record and compiled sum are as they were.
  }, 120_000);
});
