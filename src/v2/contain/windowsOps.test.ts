import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkFolders, creationTimes, defaultLaunch, ensureFolders, requireSafeFolders, setProcessDacl, watchProcess, WindowsOpError, type FolderRequest, type FolderResult, type WindowsOpsOptions } from "./windowsOps.js";

const fake = fileURLToPath(new URL("../../../test/fakes/sa-contain-ps.mjs", import.meta.url));
const via = (mode: string, extra: Record<string, string> = {}, timeoutMs?: number): WindowsOpsOptions =>
  withEnv({ SA_FAKE_MODE: mode, ...extra }, { script: fake, timeoutMs });

// The fake reads its mode from the environment the child inherits, so each case sets it around the launch.
function withEnv(env: Record<string, string>, options: WindowsOpsOptions): WindowsOpsOptions {
  return { ...options, launch: (script) => { Object.assign(process.env, env); return { file: process.execPath, args: [script] }; } };
}
const reset = () => { for (const key of ["SA_FAKE_MODE", "SA_FAKE_END_MS"]) delete process.env[key]; };

describe("PO-19 Windows ops client", () => {
  it("launches Windows PowerShell 5.1 by absolute path with the PO-19 flags", () => {
    const { file, args } = defaultLaunch("C:\\pkg\\sa-contain.ps1");
    expect(file).toMatch(/System32.WindowsPowerShell.v1\.0.powershell\.exe$/i);
    expect(args).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "C:\\pkg\\sa-contain.ps1"]);
  });

  it("DACL operation: reads the one result line (PO-3, M1-AC2)", async () => {
    reset();
    expect(await setProcessDacl(via("ok"))).toEqual({ process: true, threads: 4 });
  });

  it("folders operation: one result per folder, in order (PO-5)", async () => {
    reset();
    const got = await checkFolders(via("ok"), [{ path: "a", create: true }, { path: "a-link", create: false }, { path: "other", create: false }, { path: "wide", create: false }]);
    expect(got.map((r) => [r.path, r.created, r.reparsePoint, r.ownedByUser, r.narrowed])).toEqual([
      ["a", true, false, true, false], ["a-link", false, true, true, false], ["other", false, false, false, false], ["wide", false, false, true, true],
    ]);
    expect(await checkFolders(via("ok"), [])).toEqual([]);
  });

  it("a missing folder result is a failure, not a pass (PO-5)", async () => {
    reset();
    await expect(checkFolders(via("short"), [{ path: "a", create: false }, { path: "b", create: false }])).rejects.toThrow(/expected 2 line/);
  });

  describe("PO-5 refusal: a partial batch is never a pass (review 189 C2)", () => {
    const good = (path: string): FolderResult => ({ path, ownedByUser: true, reparsePoint: false, created: false, narrowed: false });
    const ask = (...paths: string[]): FolderRequest[] => paths.map((path) => ({ path, create: true }));
    const refusal = (requested: FolderRequest[], results: FolderResult[]) => {
      try { requireSafeFolders(requested, results); } catch (error) { return error; }
      return undefined;
    };

    it("returns an all-good batch unchanged", () => {
      const results = [good("a"), good("b")];
      expect(requireSafeFolders(ask("a", "b"), results)).toBe(results);
    });

    it.each([
      ["an error", { error: "access denied" }, /b: could not be read: access denied/],
      ["exists: false", { exists: false as const }, /b: is missing/],
      ["a reparse point", { reparsePoint: true }, /b: is a reparse point/],
      ["a reparse point with its reason", { reparsePoint: true, exists: false as const, reason: "a folder above it is a reparse point: up" }, /b: a folder above it is a reparse point: up/],
      ["another owner", { ownedByUser: false }, /b: is owned by another user/],
    ])("refuses the whole batch for %s, naming the path and the reason", (_name, change, text) => {
      const error = refusal(ask("a", "b", "c"), [good("a"), { ...good("b"), ...change }, good("c")]);
      expect(error).toBeInstanceOf(WindowsOpError);
      expect((error as Error).message).toMatch(text);
      expect((error as Error).message).not.toMatch(/(^|; )(a|c): /);
    });

    it("names every folder it refuses", () => {
      const error = refusal(ask("a", "b"), [{ ...good("a"), exists: false }, { ...good("b"), ownedByUser: false }]);
      expect((error as Error).message).toMatch(/a: is missing.*b: is owned by another user/);
    });

    it("refuses a batch shorter or longer than the request, and a result for another path", () => {
      expect((refusal(ask("a", "b"), [good("a")]) as Error).message).toMatch(/1 result\(s\) for 2 folder\(s\)/);
      expect((refusal(ask("a"), [good("a"), good("b")]) as Error).message).toMatch(/2 result\(s\) for 1 folder\(s\)/);
      expect((refusal(ask("a"), [good("z")]) as Error).message).toMatch(/result for z, not a/);
    });

    it("ensureFolders fails when the script dies, sends a bad line or an error after a good folder line", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sa-ops-")), good = '{"path":"a","ownedByUser":true,"reparsePoint":false,"created":false,"narrowed":false}';
      try {
        for (const [name, tail, text] of [
          ["dies", "process.exit(3);", /exited with code 3/], ["bad", 'process.stdout.write("{nope\\n"); process.exit(0);', /unreadable line/],
          ["error", 'process.stdout.write(JSON.stringify({ path: "b", ownedByUser: false, reparsePoint: false, created: false, narrowed: false, error: "access denied" }) + "\\n"); process.exit(0);', /b: could not be read: access denied/],
          ["short", "process.exit(0);", /1 line\(s\)|expected 2/],
        ] as const) {
          const script = join(dir, `${name}.mjs`);
          writeFileSync(script, `process.stdin.once("data", () => { process.stdout.write(${JSON.stringify(good)} + "\\n"); ${tail} });\n`);
          await expect(ensureFolders({ script, launch: (file) => ({ file: process.execPath, args: [file] }) }, [{ path: "a", create: false }, { path: "b", create: false }])).rejects.toThrow(text);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it("ensureFolders runs the script and refuses its unsafe results", async () => {
      reset();
      await expect(ensureFolders(via("ok"), [{ path: "a", create: true }, { path: "a-link", create: false }])).rejects.toThrow(/a-link: is a reparse point/);
      await expect(ensureFolders(via("ok"), [{ path: "a", create: true }])).resolves.toEqual([expect.objectContaining({ path: "a", created: true })]);
      expect(await ensureFolders(via("ok"), [])).toEqual([]);
    });
  });

  it("keeps each folder's error, exists and reason, the DACL's open, reason and threadError, and the starter's reason", async () => {
    // A script that answers with the native script's detail fields, written for this test.
    const dir = mkdtempSync(join(tmpdir(), "sa-ops-")), script = join(dir, "details.mjs");
    writeFileSync(script, `const answers = ${JSON.stringify({
      folders: [
        { path: "a", ownedByUser: true, reparsePoint: false, created: false, narrowed: false },
        { path: "missing", ownedByUser: false, reparsePoint: false, created: false, narrowed: false, exists: false },
        { path: "file", ownedByUser: false, reparsePoint: false, created: false, narrowed: false, error: "file is not a folder" },
        { path: "under", ownedByUser: false, reparsePoint: true, created: false, narrowed: false, exists: false, reason: "a folder above it is a reparse point: up" },
      ],
      dacl: [{ process: false, threads: 2, open: 1, reason: "Access is denied", threadError: "the thread listing stopped early" }],
      watch: [{ event: "gone", reason: "the starter can't be opened: Access is denied" }],
    })};
process.stdin.once("data", (text) => { for (const line of answers[JSON.parse(String(text)).op]) process.stdout.write(JSON.stringify(line) + "\\n"); process.exit(0); });
`);
    const options: WindowsOpsOptions = { script, launch: (file) => ({ file: process.execPath, args: [file] }) };
    try {
      expect(await checkFolders(options, ["a", "missing", "file", "under"].map((path) => ({ path, create: true })))).toEqual([
        { path: "a", ownedByUser: true, reparsePoint: false, created: false, narrowed: false },
        { path: "missing", ownedByUser: false, reparsePoint: false, created: false, narrowed: false, exists: false },
        { path: "file", ownedByUser: false, reparsePoint: false, created: false, narrowed: false, error: "file is not a folder" },
        { path: "under", ownedByUser: false, reparsePoint: true, created: false, narrowed: false, exists: false, reason: "a folder above it is a reparse point: up" },
      ]);
      expect(await setProcessDacl(options)).toEqual({ process: false, threads: 2, open: 1, reason: "Access is denied", threadError: "the thread listing stopped early" });
      const watch = watchProcess(options, 77, "ct-77");
      await expect(watch.started).rejects.toThrow(/could not be opened: the starter can't be opened: Access is denied/);
      expect(await watch.ended).toBe("ended");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("a script-wide error line still fails the folders operation", async () => {
    reset();
    await expect(checkFolders(via("error"), [{ path: "a", create: false }])).rejects.toThrow(/access denied/);
  });

  it("process operation: creation time per pid, null when none (PO-1)", async () => {
    reset();
    const got = await creationTimes(via("ok"), [12, 999999]);
    expect([...got]).toEqual([[12, "ct-12"], [999999, null]]);
  });

  it("failure simulations: crash, bad line, error line, hang each fail one operation without hanging", async () => {
    reset();
    await expect(setProcessDacl(via("crash"))).rejects.toThrow(/code 3.*boom/);
    await expect(setProcessDacl(via("bad-json"))).rejects.toThrow(/unreadable/);
    await expect(setProcessDacl(via("error"))).rejects.toThrow(/access denied/);
    await expect(setProcessDacl(via("hang", {}, 300))).rejects.toThrow(/no answer within 300/);
    await expect(setProcessDacl({ script: fake, launch: () => ({ file: "no-such-program-sa", args: [] }) })).rejects.toThrow(/could not start/);
    reset();
  });

  it("watch: reports the creation time, then the end (PO-19, PO-7)", async () => {
    reset();
    const watch = watchProcess(via("ok", { SA_FAKE_END_MS: "50" }), 77, "ct-77");
    expect(await watch.started).toBe("ct-77");
    expect(await watch.ended).toBe("ended");
    reset();
  });

  it("watch: a different creation time means the starter has ended (PO-1)", async () => {
    reset();
    const watch = watchProcess(via("watch-reused"), 77, "ct-77");
    expect(await watch.ended).toBe("pid reused");
    reset();
  });

  it("watch: a starter that can't be opened has ended", async () => {
    reset();
    const watch = watchProcess(via("watch-gone"), 77, "ct-77");
    await expect(watch.started).rejects.toThrow(/could not be opened/);
    expect(await watch.ended).toBe("ended");
    reset();
  });

  it("watch: a run that ends before the end report is 'script exited' so the caller restarts it (PO-7)", async () => {
    reset();
    const early = watchProcess(via("watch-exit-early"), 77, "ct-77");
    expect(await early.ended).toBe("script exited");
    const never = watchProcess(via("watch-nostart"), 77, "ct-77");
    await expect(never.started).rejects.toThrow(/ended before reporting/);
    expect(await never.ended).toBe("script exited");
    reset();
  });

  it("watch: stop closes standard input and the run ends", async () => {
    reset();
    const watch = watchProcess(via("ok"), 77, "ct-77");
    await watch.started;
    watch.stop();
    expect(await watch.ended.then(() => "ended", () => "ended")).toBe("ended");
    reset();
  });
});
