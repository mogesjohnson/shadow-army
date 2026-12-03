#!/usr/bin/env node
// Builds the Windows launcher into the package (spec v2 PO-19: a precompiled assembly at a fixed
// path, never compiled at run time). It compiles the guardian's own source, native/windows/SaContain.cs,
// which the DLL is built from too, as a console program (its Main takes `guard`), with the .NET
// Framework 4 csc.exe that ships with Windows (nothing to install). Beside it goes a record naming that
// source, the source's SHA-256 and the launcher's. The post office checks the record and the launcher
// before each launch and refuses anything else (PO-14 steps 1 and 2). The launcher starts in about
// 75 ms, where PowerShell and the script take about 320 ms.
// Other systems have no launcher to build and are skipped with a message.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** The record's `from`: src/v2/contain/windows.ts refuses a launcher whose record names other source. */
export const GUARDIAN_SOURCE = "native/windows/SaContain.cs";

/** The compiled checksums module; the launcher's own sum goes in its `sa-launcher:` literal (PO-13, PO-14 step 2). */
export const CHECKSUMS_TARGET = join("dist", "v2", "contain", "checksums.js");
const SUM_LITERAL = /"sa-launcher:(?:none|[0-9a-f]{64})"/g;

/** The compiled module with its one `sa-launcher:` literal set to `digest`. */
export function embedLauncherSum(code, digest) {
  const found = code.match(SUM_LITERAL) ?? [];
  if (found.length !== 1) throw new Error(`expected one "sa-launcher:" literal, found ${found.length}`);
  return code.replace(SUM_LITERAL, () => `"sa-launcher:${digest}"`);
}

/** The Framework 4 compiler in the Windows folder, 64-bit first; undefined when neither is there. */
export function frameworkCompiler(windows = process.env.SystemRoot ?? "C:\\Windows", exists = existsSync) {
  return ["Framework64", "Framework"].map((dir) => join(windows, "Microsoft.NET", dir, "v4.0.30319", "csc.exe")).find((path) => exists(path));
}

/**
 * Puts `built` at `target`. A launcher a soldier is running can't be replaced or deleted, but it can be
 * renamed, so the old one is moved aside first and deleted if nothing runs it. One still running stays
 * as `<name>.old-*` until a later build deletes it (Claude review 178 C1).
 */
export function replaceLauncher(built, target, { rename = renameSync, remove = rmSync, list = readdirSync } = {}) {
  const folder = dirname(target), name = basename(target);
  const tryRemove = (path) => { try { remove(path, { force: true }); } catch { /* still running */ } };
  for (const file of list(folder)) if (file.startsWith(`${name}.old-`)) tryRemove(join(folder, file));
  const aside = `${target}.old-${process.pid}-${Date.now()}`;
  let moved = false;
  try { rename(target, aside); moved = true; } catch (error) { if (error?.code !== "ENOENT") throw error; }
  rename(built, target);
  if (moved) tryRemove(aside);
}

export async function main({ platform = process.platform, cwd = root } = {}) {
  if (platform !== "win32") {
    console.log(`build-windows-launcher: no Windows launcher to build on ${platform}; skipped.`);
    return 0;
  }
  const csc = frameworkCompiler();
  if (!csc) {
    console.error("build-windows-launcher: the .NET Framework 4 csc.exe is not in the Windows folder, so the launcher was not built and no soldier can start from this checkout.");
    return 1;
  }
  const checksums = join(cwd, CHECKSUMS_TARGET);
  if (!existsSync(checksums)) {
    console.error(`build-windows-launcher: ${CHECKSUMS_TARGET} is missing; run tsc first.`);
    return 1;
  }
  const out = join(cwd, "dist", "native", "windows");
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(out, "build-"));
  try {
    const source = join(cwd, ...GUARDIAN_SOURCE.split("/")), binary = join(work, "shadow-supervisor.exe");
    const result = spawnSync(csc, ["/nologo", "/optimize+", "/target:exe", "/reference:System.Web.Extensions.dll", `/out:${binary}`, source], { encoding: "utf8", windowsHide: true });
    if (result.error || result.status !== 0) {
      console.error(`build-windows-launcher: csc.exe failed:\n${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`);
      return 1;
    }
    const record = join(work, "shadow-supervisor.json");
    writeFileSync(record, `${JSON.stringify({ from: GUARDIAN_SOURCE, source: sha256(readFileSync(source)), sha256: sha256(readFileSync(binary)) })}\n`);
    // The sum goes into the code first: a launcher without its sum is refused, so a half-finished build fails closed.
    writeFileSync(checksums, embedLauncherSum(readFileSync(checksums, "utf8"), sha256(readFileSync(binary))));
    replaceLauncher(binary, join(out, "shadow-supervisor.exe"));
    renameSync(record, join(out, "shadow-supervisor.json"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`build-windows-launcher: built ${join("dist", "native", "windows", "shadow-supervisor.exe")} from ${GUARDIAN_SOURCE} with ${csc}.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
