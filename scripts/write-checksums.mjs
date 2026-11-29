// Writes the SHA-256 of each shipped containment file into the compiled checksums module (spec v2
// PO-13, PO-20). Run it after `tsc`: it replaces the one `"sa-checksums:{...}"` literal in
// dist/v2/contain/checksums.js, so the source stays free of sums and a rebuild rewrites them.
// A checkout has only its own system's files and records those; `--all` (the release) fails when
// any file of SHIPPED is missing.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The same list as SHIPPED in src/v2/contain/checksums.ts; a test keeps the two equal. */
export const SHIPPED = [
  "native/linux-x64/sa-contain",
  "native/linux-arm64/sa-contain",
  "native/darwin/sa-contain",
  "native/windows/sa-contain.ps1",
  "native/windows/SaContain.dll",
];

export const TARGET = join("dist", "v2", "contain", "checksums.js");

/** The recorded literal; it starts with `{`, so the module's MARKER constant never matches. */
export const LITERAL = /"sa-checksums:\{(?:[^"\\\n]|\\.)*"/g;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Hashes the shipped files present under `dir`; keys come out in SHIPPED's order. */
export function hashFiles(dir, files = SHIPPED, read = readFileSync) {
  const sums = {};
  const missing = [];
  for (const file of files) {
    const path = join(dir, file);
    if (!existsSync(path)) missing.push(file);
    else sums[file] = sha256(read(path));
  }
  return { sums, missing };
}

/** The compiled module with its one recorded literal replaced by `sums`. */
export function embed(source, sums) {
  const found = source.match(LITERAL) ?? [];
  if (found.length !== 1) throw new Error(`expected one "sa-checksums:{" literal, found ${found.length}`);
  const literal = JSON.stringify(`sa-checksums:${JSON.stringify(sums)}`);
  return source.replace(LITERAL, () => literal);
}

export function main({ argv = process.argv.slice(2), cwd = root, log = console.log, error = console.error } = {}) {
  const all = argv.includes("--all");
  const target = join(cwd, TARGET);
  if (!existsSync(target)) {
    error(`write-checksums: ${TARGET} is missing; run tsc first.`);
    return 1;
  }
  const { sums, missing } = hashFiles(cwd);
  if (all && missing.length > 0) {
    error(`write-checksums: the release needs every shipped file; missing ${missing.join(", ")}.`);
    return 1;
  }
  let next;
  try {
    next = embed(readFileSync(target, "utf8"), sums);
  } catch (err) {
    error(`write-checksums: ${TARGET}: ${err.message}.`);
    return 1;
  }
  // Written beside the target and renamed over it, so a reader never sees half a module.
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, target);
  const names = Object.keys(sums);
  log(`write-checksums: recorded ${names.length ? names.join(", ") : "no files"} in ${TARGET}.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
