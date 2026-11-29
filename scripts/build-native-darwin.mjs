#!/usr/bin/env node
// Builds the macOS containment helper (spec v2 PO-12, PO-13, PO-18) from native/darwin/sa-contain.c
// with the system's C compiler: one universal binary with arm64 and x86_64 code, at PO-12's
// native/darwin/sa-contain. The private calls are looked up when the helper runs, so the
// build links nothing but the system's C library. Signing and notarizing come with M6 (PO-18).
// Off macOS it builds nothing and says so. Without a compiler it fails. The previous helper is
// removed first, and the new one is published under its name only after a compile that succeeded
// and left a universal Mach-O executable with both processors' code.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = join("native", "darwin", "sa-contain.c");
export const OUT_DIR = join("native", "darwin"); // PO-12: beside its source, as Linux's native/linux-<arch>
// PO-12: the oldest macOS that CI tests. M1b-33b's matrix sets the oldest runner; keep the two equal.
export const MACOS_MIN = "13.0";
// Mach-O CPU types (mach/machine.h): CPU_TYPE_ARM64 and CPU_TYPE_X86_64.
export const CPU_TYPES = { arm64: 0x0100000c, x86_64: 0x01000007 };

export const compileArgs = ({ out, cwd }) => [
  "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-arch", "arm64", "-arch", "x86_64",
  `-mmacosx-version-min=${MACOS_MIN}`, `-ffile-prefix-map=${cwd}=/_/`, "-o", out, SOURCE,
];

/** Why `file` isn't a universal Mach-O executable with arm64 and x86_64 code, or undefined. */
export function machoProblem(file) {
  if (file.length < 8 || file.readUInt32BE(0) !== 0xcafebabe) return "not a universal (fat) Mach-O binary";
  const count = file.readUInt32BE(4);
  if (count === 0 || 8 + count * 20 > file.length) return "its architecture table is empty or truncated";
  const found = new Set();
  for (let at = 8; at < 8 + count * 20; at += 20) {
    const [cpu, offset, size] = [file.readUInt32BE(at), file.readUInt32BE(at + 8), file.readUInt32BE(at + 12)];
    if (offset + size > file.length || size < 16) return "truncated: a slice ends outside the file";
    if (file.readUInt32LE(offset) !== 0xfeedfacf) return "a slice isn't a 64-bit Mach-O image";
    if (file.readUInt32LE(offset + 4) !== cpu) return "a slice's processor differs from its table entry";
    if (file.readUInt32LE(offset + 12) !== 2) return "a slice isn't an executable (MH_EXECUTE)";
    found.add(cpu);
  }
  for (const [name, cpu] of Object.entries(CPU_TYPES)) if (!found.has(cpu)) return `it has no ${name} code`;
  return undefined;
}

export function main({ platform = process.platform, cwd = root, run = spawnSync, log = console.log, error = console.error } = {}) {
  if (platform !== "darwin") { log(`build-native-darwin: skipped on ${platform}; the helper is built on macOS.`); return 0; }
  const outDir = join(cwd, OUT_DIR);
  const helper = join(outDir, "sa-contain");
  rmSync(helper, { force: true }); // never leave a previous build under the helper's name
  const probe = run("cc", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    error("build-native-darwin: no C compiler (`cc`); install the Xcode Command Line Tools and build again.");
    return 1;
  }
  mkdirSync(outDir, { recursive: true });
  const own = mkdtempSync(join(outDir, ".build-"));
  try {
    const tmp = join(own, "sa-contain");
    const result = run("cc", compileArgs({ out: tmp, cwd }), { cwd, stdio: "inherit" });
    if (result.error || result.status !== 0) { error(`build-native-darwin: cc failed to build ${SOURCE}.`); return 1; }
    const problem = machoProblem(readFileSync(tmp));
    if (problem) { error(`build-native-darwin: sa-contain not published: ${problem}.`); return 1; }
    renameSync(tmp, helper);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
  log(`build-native-darwin: built ${join(OUT_DIR, "sa-contain")}.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
