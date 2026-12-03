#!/usr/bin/env node
// Builds the Windows guardian's DLL (spec v2 PO-19, PO-20) from native/windows/SaContain.cs for the
// .NET Framework 4 that Windows PowerShell 5.1 runs on, with the .NET SDK's C# compiler: deterministic
// output, the checkout's path mapped away, and C# 5. It writes dist/native/windows/SaContain.dll and
// copies sa-contain.ps1 beside it, since the script loads the DLL from its own folder.
// Off Windows it builds nothing and says so. Without the .NET SDK it fails: nothing else is deterministic.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = join("native", "windows", "SaContain.cs");
export const SCRIPT = join("native", "windows", "sa-contain.ps1");
export const OUT_DIR = join("dist", "native", "windows");
export const REFERENCES = ["mscorlib.dll", "System.dll", "System.Core.dll", "System.Web.Extensions.dll"];

/** The SDK's csc.dll from `dotnet --list-sdks` lines ("10.0.404 [C:\Program Files\dotnet\sdk]"), newest last. */
export function cscFrom(listing) {
  const sdks = listing.split(/\r?\n/).map((line) => /^(\S+) \[(.+)\]$/.exec(line.trim())).filter(Boolean);
  const last = sdks.at(-1);
  return last ? join(last[2], last[1], "Roslyn", "bincore", "csc.dll") : undefined;
}

/** The compiler's arguments; `framework` is the .NET Framework 4 folder whose assemblies it references. */
export function compileArgs({ csc, framework, out, cwd }) {
  return [csc, "-nologo", "-noconfig", "-nostdlib+", "-target:library", "-platform:anycpu", "-optimize+",
    "-deterministic+", `-pathmap:${cwd}=/_/`, "-langversion:5", "-warnaserror+",
    ...REFERENCES.map((name) => `-reference:${join(framework, name)}`), `-out:${out}`, SOURCE];
}

/** Why `file` isn't a .NET assembly's PE image, or undefined when it is one (MZ, PE, a CLR header). */
export function peProblem(file) {
  if (file.length < 0x40 || file.toString("latin1", 0, 2) !== "MZ") return "no MZ header";
  const pe = file.readUInt32LE(0x3c);
  if (pe + 24 > file.length || file.toString("latin1", pe, pe + 4) !== "PE\0\0") return "no PE header";
  const optional = pe + 24;
  const clrEntry = optional + (file.readUInt16LE(optional) === 0x20b ? 224 : 208);
  if (clrEntry + 8 > file.length || file.readUInt32LE(clrEntry) === 0) return "no CLR header: not a .NET assembly";
  return undefined;
}

export function main({
  platform = process.platform,
  cwd = root,
  env = process.env,
  run = spawnSync,
  log = console.log,
  error = console.error,
} = {}) {
  if (platform !== "win32") { log(`build-native-windows: skipped on ${platform}; the DLL is built on Windows.`); return 0; }
  const outDir = join(cwd, OUT_DIR);
  const dll = join(outDir, "SaContain.dll");
  rmSync(dll, { force: true }); // never leave a previous build under the DLL's name
  const sdks = run("dotnet", ["--list-sdks"], { encoding: "utf8" });
  const csc = !sdks.error && sdks.status === 0 ? cscFrom(sdks.stdout ?? "") : undefined;
  if (!csc) { error("build-native-windows: the .NET SDK (`dotnet`) is needed to build SaContain.dll."); return 1; }
  const framework = join(env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319");
  mkdirSync(outDir, { recursive: true });
  const own = mkdtempSync(join(outDir, ".build-"));
  try {
    const tmp = join(own, "SaContain.dll");
    const result = run("dotnet", compileArgs({ csc, framework, out: tmp, cwd }), { cwd, stdio: "inherit" });
    if (result.error || result.status !== 0) { error(`build-native-windows: csc failed to build ${SOURCE}.`); return 1; }
    const problem = peProblem(readFileSync(tmp));
    if (problem) { error(`build-native-windows: SaContain.dll not published: ${problem}.`); return 1; }
    copyFileSync(join(cwd, SCRIPT), join(outDir, "sa-contain.ps1"));
    renameSync(tmp, dll);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
  log(`build-native-windows: built ${join(OUT_DIR, "SaContain.dll")}.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
