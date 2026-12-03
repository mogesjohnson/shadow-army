// The macOS containment helper (native/darwin/sa-contain.c), part 1, and its build script.
// The build script's checks run everywhere. The helper's tests build it with the system's C
// compiler and run it with a Unix socket on fd 3.
// Not tested: off macOS, or without `cc`, the helper's tests skip (D-34). No Mac is at hand, so
// they run only on CI's macOS runners, which have SIP off.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs script with no type declarations
import { compileArgs, CPU_TYPES, machoProblem, main, MACOS_MIN, OUT_DIR } from "../../scripts/build-native-darwin.mjs";

const source = fileURLToPath(new URL("./sa-contain.c", import.meta.url));
const canBuild = process.platform === "darwin" && spawnSync("cc", ["--version"]).status === 0;

/** A universal Mach-O image: one 32-byte slice per [cputype, filetype]. */
function fat(slices: Array<[number, number]>): Buffer {
  const file = Buffer.alloc(64 + slices.length * 32);
  file.writeUInt32BE(0xcafebabe, 0);
  file.writeUInt32BE(slices.length, 4);
  slices.forEach(([cpu, type], i) => {
    const at = 8 + i * 20;
    const offset = 64 + i * 32;
    file.writeUInt32BE(cpu, at);
    file.writeUInt32BE(offset, at + 8);
    file.writeUInt32BE(32, at + 12);
    file.writeUInt32LE(0xfeedfacf, offset);
    file.writeUInt32LE(cpu, offset + 4);
    file.writeUInt32LE(type, offset + 12);
  });
  return file;
}

describe("build-native-darwin", () => {
  const both: Array<[number, number]> = [[CPU_TYPES.arm64, 2], [CPU_TYPES.x86_64, 2]];

  it("accepts a universal executable with arm64 and x86_64 code (PO-12)", () => {
    expect(machoProblem(fat(both))).toBeUndefined();
  });

  it("refuses a thin binary, a missing processor, a library slice and a truncated table", () => {
    const thin = Buffer.alloc(32);
    thin.writeUInt32LE(0xfeedfacf, 0);
    expect(machoProblem(thin)).toMatch(/not a universal/);
    expect(machoProblem(fat([[CPU_TYPES.arm64, 2]]))).toMatch(/no x86_64 code/);
    expect(machoProblem(fat([[CPU_TYPES.arm64, 2], [CPU_TYPES.x86_64, 6]]))).toMatch(/MH_EXECUTE/);
    expect(machoProblem(fat(both).subarray(0, 40))).toMatch(/truncated/);
  });

  it("builds both processors' code for the oldest tested macOS, with warnings as errors", () => {
    const args = compileArgs({ out: "o", cwd: "/c" }).join(" ");
    expect(args).toContain("-arch arm64 -arch x86_64");
    expect(args).toContain(`-mmacosx-version-min=${MACOS_MIN}`);
    expect(args).toContain("-Werror");
    expect(args).not.toMatch(/-l\w|-framework/); // links only the system's C library
  });

  it("skips off macOS, and fails without a compiler after removing the old helper", () => {
    const logs: string[] = [];
    expect(main({ platform: "linux", log: (m: string) => logs.push(m) })).toBe(0);
    expect(logs[0]).toMatch(/skipped on linux/);
    const cwd = mkdtempSync(join(tmpdir(), "sa-darwin-build-"));
    try {
      mkdirSync(join(cwd, OUT_DIR), { recursive: true });
      writeFileSync(join(cwd, OUT_DIR, "sa-contain"), "old");
      const noCc = () => ({ status: null, error: new Error("ENOENT") });
      expect(main({ platform: "darwin", cwd, run: noCc, error: () => {} })).toBe(1);
      expect(existsSync(join(cwd, OUT_DIR, "sa-contain"))).toBe(false);
      // A compile that "succeeds" but leaves no Mach-O is never published.
      const fake = (_cmd: string, args: string[]) => {
        const at = args.indexOf("-o"); // absent in the `cc --version` probe
        if (at >= 0) writeFileSync(args[at + 1], "not a binary");
        return { status: 0 };
      };
      expect(main({ platform: "darwin", cwd, run: fake, error: () => {} })).toBe(1);
      expect(existsSync(join(cwd, OUT_DIR, "sa-contain"))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

interface Run { lines: Array<Record<string, unknown>>; raw: string; code: number | null }

let dir = "";
let helper = "";

function run(args: string[], fd3: "pipe" | "ignore" = "pipe"): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, args, { stdio: ["ignore", "ignore", "ignore", fd3] });
    let raw = "";
    (child.stdio[3] as net.Socket | null)?.on("data", (chunk) => { raw += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      const lines = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      resolve({ lines, raw, code });
    });
  });
}

const exited = (child: ChildProcess) => new Promise((resolve) => child.on("exit", resolve));

describe.skipIf(!canBuild)("sa-contain (macOS)", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sa-contain-darwin-"));
    helper = join(dir, "sa-contain");
    const cc = spawnSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-o", helper, source]);
    expect(cc.stderr.toString()).toBe("");
    expect(cc.status).toBe(0);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("check finds every call and reads its own coalition with the expected sizes (PO-14 step 3, PO-18)", async () => {
    const r = await run(["check"]);
    expect(r.code).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ op: "check", ok: true });
    expect(r.lines[0].coalition).toMatch(/^[1-9]\d*$/);
    expect(r.lines[0].uniqueid).toMatch(/^[1-9]\d*$/);
  });

  it("reads a child's identity, and the child is in its parent's coalition (PO-11, PO-18)", async () => {
    const own = (await run(["info", String(process.pid)])).lines[0];
    expect(own).toMatchObject({ op: "info", ok: true, pid: process.pid });
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    let childId = "";
    try {
      const info = (await run(["info", String(child.pid)])).lines[0];
      expect(info).toMatchObject({ op: "info", ok: true, pid: child.pid, coalition: own.coalition });
      expect(info.start_sec).toBeGreaterThan(0);
      childId = String(info.uniqueid);
      // Bound to its unique id: the same process answers, any other unique id is "gone".
      const bound = await run(["info", String(child.pid), String(info.uniqueid)]);
      expect(bound.lines[0]).toMatchObject({ ok: true, uniqueid: info.uniqueid });
      const other = (BigInt(info.uniqueid as string) + 1000n).toString();
      expect((await run(["info", String(child.pid), other])).lines[0]).toEqual({ op: "info", ok: true, result: "gone" });
      const members = (await run(["members", String(own.coalition)])).lines[0];
      expect(members).toMatchObject({ op: "members", ok: true, coalition: own.coalition });
      expect(members.members).toContainEqual([child.pid, info.uniqueid]);
      expect(members.members).toContainEqual([process.pid, own.uniqueid]);
    } finally {
      child.kill("SIGKILL");
      await exited(child);
    }
    expect((await run(["info", String(child.pid), childId])).lines[0]).toMatchObject({ result: "gone" });
  });

  it("lists no member for a coalition that doesn't exist", async () => {
    const r = await run(["members", "18446744073709551615"]);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatchObject({ ok: true, members: [] });
  });

  it("refuses unknown operations and bad arguments, and does nothing (PO-17)", async () => {
    for (const args of [["guard", "/bin/sleep", "1"], ["bogus"], [], ["check", "x"], ["info", "0"], ["info", "01"],
      ["info", "-1"], ["info", "1", "x"], ["info", "4294967296"], ["members"], ["members", "18446744073709551616"]]) {
      const r = await run(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.lines).toEqual([{ ok: false, reason: "unknown operation" }]);
    }
  });

  it("exits 2 and writes nothing when fd 3 isn't a connected Unix socket (PO-17)", async () => {
    const r = await run(["check"], "ignore");
    expect(r.code).toBe(2);
    expect(r.raw).toBe("");
  });
});
