// Writes the SHA-256 of each shipped containment file into the compiled checksums module (spec v2
// PO-13, PO-20). Run it after `tsc`: it replaces the one `"sa-checksums:{...}"` literal in
// dist/v2/contain/checksums.js, so the source stays free of sums and a rebuild rewrites them.
// A checkout has only its own system's files and records those; `--all` (the release) fails when
// any file of SHIPPED is missing.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/**
 * The recorded literal; it starts with `{`, so the module's MARKER constant never matches. tsc writes it in double quotes;
 * once a record holds a sum, a bundle's esbuild rewrites it in single quotes (fewer escapes), so a rerun finds that form.
 */
export const LITERAL = /(["'`])sa-checksums:\{(?:(?!\1)[^\\\n$]|\\.)*\1/g;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Hashes the shipped files present under `dir`; keys come out in SHIPPED's order. */
export function hashFiles(dir, files = SHIPPED, read = readFileSync) {
  const sums = {};
  const missing = [];
  const unreadable = [];
  for (const file of files) {
    const path = join(dir, file);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) missing.push(file);
    else if (!stat.isFile()) unreadable.push(`${file} (not a file)`);
    else {
      try {
        sums[file] = sha256(read(path));
      } catch (err) {
        unreadable.push(`${file} (${err.code ?? err.message})`);
      }
    }
  }
  return { sums, missing, unreadable };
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
  const { sums, missing, unreadable } = hashFiles(cwd);
  if (unreadable.length > 0) {
    error(`write-checksums: can't hash ${unreadable.join(", ")}.`);
    return 1;
  }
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
  try {
    writeFileSync(tmp, next);
    renameSync(tmp, target);
  } catch (err) {
    error(`write-checksums: can't write ${TARGET}: ${err.code ?? err.message}.`);
    return 1;
  } finally {
    rmSync(tmp, { force: true }); // never leave a stray file in dist/ to be packed
  }
  const names = Object.keys(sums);
  log(`write-checksums: recorded ${names.length ? names.join(", ") : "no files"} in ${TARGET}.`);
  return 0;
}

// Compared by real path: a checkout reached through a link must still run main().
const real = (path) => { try { return realpathSync(path); } catch { return path; } };
if (process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1])) {
  process.exitCode = main();
}
