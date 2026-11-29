// Release reproducibility and supply-chain check (PO-20, M1-AC21).
// Pure functions first; the command line at the bottom wires them to a build command and `npm audit`.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const SUMS_NAME = "SHA256SUMS";

/** Every file under `dir` as a forward-slash relative path, sorted, without SHA256SUMS itself. */
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.filter((f) => f !== SUMS_NAME).sort();
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Map of relative path to SHA-256 for every file under `dir`. */
export function hashTree(dir) {
  return new Map(listFiles(dir).map((f) => [f, sha256(join(dir, f))]));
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
