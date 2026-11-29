// Release reproducibility and supply-chain check (PO-20, M1-AC21).
// Pure functions first; the command line at the bottom wires them to a build command and `npm audit`.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const SUMS_NAME = "SHA256SUMS";

/** Every file under `dir` as a forward-slash relative path, sorted, without SHA256SUMS itself. */
export function listFiles(dir, keepSums = false) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.filter((f) => keepSums || f !== SUMS_NAME).sort();
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Map of relative path to SHA-256 for every file under `dir`. */
export function hashTree(dir, keepSums = false) {
  return new Map(listFiles(dir, keepSums).map((f) => [f, sha256(join(dir, f))]));
}

/** Files that differ, are missing, or are extra between two hash maps, as readable problems. */
export function compareTrees(a, b) {
  const problems = [];
  for (const [file, hash] of a) {
    if (!b.has(file)) problems.push(`${file}: only in the first build`);
    else if (b.get(file) !== hash) problems.push(`${file}: differs between builds`);
  }
  for (const file of b.keys()) if (!a.has(file)) problems.push(`${file}: only in the second build`);
  return problems;
}

/** The SHA256SUMS text (`<hash>  <path>`, LF, sorted) for a hash map. */
export function formatSums(hashes) {
  return [...hashes].sort(([x], [y]) => (x < y ? -1 : 1)).map(([f, h]) => `${h}  ${f}\n`).join("");
}

/** Parse SHA256SUMS text; a malformed line is a problem, never skipped. */
export function parseSums(text) {
  const hashes = new Map();
  const problems = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line === "") return;
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m) problems.push(`${SUMS_NAME} line ${i + 1}: not "<sha256>  <path>"`);
    else if (hashes.has(m[2])) problems.push(`${SUMS_NAME} line ${i + 1}: ${m[2]} listed twice`);
    else hashes.set(m[2], m[1]);
  });
  return { hashes, problems };
}

/** Check a directory against its SHA256SUMS: every file listed, none extra, every hash right. */
export function verifySums(dir) {
  let text;
  try {
    text = readFileSync(join(dir, SUMS_NAME), "utf8");
  } catch {
    return [`${SUMS_NAME} is missing from ${dir}`];
  }
  const { hashes, problems } = parseSums(text);
  const actual = hashTree(dir);
  for (const [file, hash] of hashes) {
    if (!actual.has(file)) problems.push(`${file}: listed in ${SUMS_NAME} but not shipped`);
    else if (actual.get(file) !== hash) problems.push(`${file}: does not match ${SUMS_NAME}`);
  }
  for (const file of actual.keys()) if (!hashes.has(file)) problems.push(`${file}: shipped but not in ${SUMS_NAME}`);
  return problems;
}

// ---- Bundled dependencies: advisories, licenses, release notes (PO-13, PO-20) ----

export const DEFAULT_LICENSES = ["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "BlueOak-1.0.0", "CC0-1.0"];

/** Bundled (non-dev) packages of an npm lockfile v2/v3 as `{ name, version, license }`, sorted. */
export function bundledPackages(lock) {
  const out = [];
  for (const [path, info] of Object.entries(lock.packages ?? {})) {
    if (path === "" || info.dev || info.devOptional) continue;
    const name = info.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    out.push({ name, version: info.version, license: info.license ?? "UNKNOWN" });
  }
  return out.sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
}

/** Every license in an SPDX `OR`/`AND` expression must be on the allowlist, except that `OR` needs only one side. */
export function licenseAllowed(expression, allowed) {
  // Mixed AND/OR with grouping is refused rather than parsed: failing closed beats a wrong precedence.
  if (/[()]/.test(expression) && /\sAND\s/.test(expression) && /\sOR\s/.test(expression)) return false;
  const ors = String(expression).replace(/[()]/g, " ").split(/\s+OR\s+/);
  return ors.some((part) => part.split(/\s+AND\s+/).every((id) => allowed.includes(id.trim())));
}

export function checkLicenses(bundled, allowed = DEFAULT_LICENSES) {
  return bundled
    .filter((p) => !licenseAllowed(p.license, allowed))
    .map((p) => `${p.name}@${p.version}: license ${p.license} is not on the allowlist`);
}

/** Advisories from `npm audit --json` that hit a bundled package; build-only tools are ignored. */
export function checkAdvisories(audit, bundled) {
  if (audit.error || typeof audit.vulnerabilities !== "object" || audit.vulnerabilities === null) return ["the audit report is missing or is an error"];
  const names = new Set(bundled.map((p) => p.name));
  return Object.entries(audit.vulnerabilities)
    .filter(([name]) => names.has(name))
    .map(([name, v]) => `${name}: ${v.severity ?? "unknown"} advisory`);
}

/** The release notes' list of every bundled dependency with its version and license. */
export function releaseNotesList(bundled) {
  return bundled.map((p) => `- ${p.name} ${p.version} (${p.license})\n`).join("");
}

// ---- Command line ----

/** Run `command` twice, each time with SA_RELEASE_OUT set to a fresh folder; return both trees' problems. */
export function buildTwice(command, outDir, run = spawnSync) {
  const hashes = [];
  for (const n of [1, 2]) {
    const dir = join(outDir, `build-${n}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const r = run(command[0], command.slice(1), { env: { ...process.env, SA_RELEASE_OUT: dir }, encoding: "utf8" });
    if (r.error || r.status !== 0) return { problems: [`build ${n} failed: ${r.error?.message ?? `exit ${r.status}`}`] };
    hashes.push(hashTree(dir, true));
    if (hashes[n - 1].size === 0) return { problems: [`build ${n} wrote no files to SA_RELEASE_OUT`] };
  }
  return { problems: compareTrees(hashes[0], hashes[1]), first: join(outDir, "build-1"), hashes: hashes[0] };
}

/** Problems where `expected` (a SHA256SUMS-format file's hashes) disagrees with the built tree. */
export function compareToSums(label, expectedText, built) {
  const { hashes, problems } = parseSums(expectedText);
  return [...problems, ...compareTrees(hashes, built).map((p) => `${label}: ${p}`)];
}

/** `check-release.mjs --out <dir> [--lock package-lock.json] --audit audit.json [--embedded sums] [--ci-sums sums] -- <build command...>` */
export function main(argv) {
  const dash = argv.indexOf("--");
  const head = dash < 0 ? argv : argv.slice(0, dash);
  const flag = (name) => (head.includes(name) ? head[head.indexOf(name) + 1] : null);
  const out = flag("--out");
  if (!out || !flag("--audit") || dash < 0 || dash === argv.length - 1) {
    console.error("usage: check-release.mjs --out <dir> [--lock <file>] --audit <file> [--embedded <file>] [--ci-sums <file>] -- <build command...>");
    return 2;
  }
  const lock = JSON.parse(readFileSync(flag("--lock") ?? "package-lock.json", "utf8"));
  const bundled = bundledPackages(lock);
  const problems = checkLicenses(bundled);
  problems.push(...checkAdvisories(JSON.parse(readFileSync(flag("--audit"), "utf8")), bundled));
  const built = buildTwice(argv.slice(dash + 1), out);
  problems.push(...built.problems);
  if (built.first) {
    // A SHA256SUMS the build wrote itself is verified as it is; ours is written only when the build has none.
    if (!built.hashes.has(SUMS_NAME)) writeFileSync(join(built.first, SUMS_NAME), formatSums(built.hashes));
    problems.push(...verifySums(built.first));
    const files = hashTree(built.first);
    for (const [name, label] of [["--embedded", "post office checksums"], ["--ci-sums", "CI run checksums"]]) {
      if (flag(name)) problems.push(...compareToSums(label, readFileSync(flag(name), "utf8"), files));
    }
    writeFileSync(join(out, "release-notes-dependencies.md"), releaseNotesList(bundled));
  }
  for (const p of problems) console.error(`release check: ${p}`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
