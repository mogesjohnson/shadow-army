import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SHIPPED as TS_SHIPPED } from "../src/v2/contain/checksums.ts";
import { SHIPPED, TARGET, embed, hashFiles, main, sha256 } from "./write-checksums.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A checkout with tsc's output of checksums.ts and the given shipped files. */
function checkout(files, { compile = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-write-checksums-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  if (compile) {
    const out = join(dir, "dist");
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    const args = [tsc, "--ignoreConfig", "--outDir", out, "--rootDir", join(repo, "src"), "--module", "NodeNext",
      "--moduleResolution", "NodeNext", "--target", "ES2022", "--types", "node", "--skipLibCheck",
      join(repo, "src", "v2", "contain", "checksums.ts")];
    const result = spawnSync(process.execPath, args, { cwd: repo, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }
  return dir;
}

const quiet = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l), error: (l) => lines.push(l) };
};

describe("write-checksums", () => {
  it("lists the same files as checksums.ts", () => {
    expect(SHIPPED).toEqual([...TS_SHIPPED]);
  });

  it("hashes only the files present", () => {
    const dir = checkout({ "native/windows/sa-contain.ps1": "ps" }, { compile: false });
    const { sums, missing } = hashFiles(dir);
    expect(sums).toEqual({ "native/windows/sa-contain.ps1": sha256(Buffer.from("ps")) });
    expect(missing).toHaveLength(SHIPPED.length - 1);
  });

  it("replaces exactly one literal and refuses none or two", () => {
    const one = 'x = parse("sa-checksums:{}"); m = "sa-checksums:";';
    expect(embed(one, { a: "1" })).toBe('x = parse("sa-checksums:{\\"a\\":\\"1\\"}"); m = "sa-checksums:";');
    expect(() => embed("nothing", {})).toThrow(/found 0/);
    expect(() => embed('"sa-checksums:{}" "sa-checksums:{}"', {})).toThrow(/found 2/);
  });

  it("is idempotent: a rebuild rewrites the recorded sums", () => {
    const once = embed('p("sa-checksums:{}")', { a: "1" });
    expect(embed(once, { b: "2" })).toBe(embed('p("sa-checksums:{}")', { b: "2" }));
  });

  it("writes sums the compiled module loads and verifies (PO-13)", async () => {
    const files = { "native/linux-x64/sa-contain": "helper", "native/windows/SaContain.dll": "dll" };
    const dir = checkout(files);
    const io = quiet();
    expect(main({ argv: [], cwd: dir, ...io })).toBe(0);
    const mod = await import(`${pathToFileURL(join(dir, TARGET)).href}?t=${Date.now()}`);
    expect({ ...mod.CHECKSUMS }).toEqual({
      "native/linux-x64/sa-contain": sha256(Buffer.from("helper")),
      "native/windows/SaContain.dll": sha256(Buffer.from("dll")),
    });
    const names = Object.keys(files);
    expect(await mod.verifyShipped(names, { root: dir })).toBeNull();
    writeFileSync(join(dir, names[1]), "tampered");
    expect(await mod.verifyShipped(names, { root: dir })).toEqual({ cause: "changed", file: names[1] });
  });

  it("with --all, fails when a shipped file is missing and leaves the module alone", () => {
    const dir = checkout({ "native/linux-x64/sa-contain": "helper" });
    const before = readFileSync(join(dir, TARGET), "utf8");
    const io = quiet();
    expect(main({ argv: ["--all"], cwd: dir, ...io })).toBe(1);
    expect(io.lines.join("\n")).toMatch(/missing native\/linux-arm64\/sa-contain/);
    expect(readFileSync(join(dir, TARGET), "utf8")).toBe(before);
  });

  it("fails on a shipped path it can't hash, in any mode", () => {
    const dir = checkout({ "native/darwin/sa-contain/x": "a folder, not a file" });
    const io = quiet();
    expect(main({ argv: [], cwd: dir, ...io })).toBe(1);
    expect(io.lines[0]).toMatch(/native\/darwin\/sa-contain \(not a file\)/);
  });

  it("fails before tsc has run", () => {
    const io = quiet();
    expect(main({ argv: [], cwd: checkout({}, { compile: false }), ...io })).toBe(1);
    expect(io.lines[0]).toMatch(/run tsc first/);
  });
});
