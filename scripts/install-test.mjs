// Package install test (spec v2 VER-2, PO-21; M1-AC7, M1-AC17 install).
// Packs the package, installs the tarball into an empty prefix with no compiler on PATH, and runs `sa`.
// Pure checks first; `main` wires them to npm. Needs `dist/` built and network for the runtime dependencies.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Lifecycle scripts npm runs when it installs a package: a shipped package may carry none. */
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
/** Compilers and build tools the install must not need. */
export const COMPILERS = ["cc", "gcc", "g++", "clang", "make", "cl", "msbuild", "node-gyp", "python", "python3"];

/** Problems in a packed package.json that would make the install need a script or a compiler. */
export function manifestProblems(pkg) {
  const problems = [];
  for (const name of INSTALL_SCRIPTS) {
    if (pkg.scripts?.[name]) problems.push(`package.json has a "${name}" script: the package must install with none`);
  }
  if (pkg.gypfile) problems.push("package.json sets gypfile: the package must not compile at install");
  if (!pkg.bin || !pkg.bin.sa) problems.push('package.json has no "sa" bin');
  return problems;
}

const hasTool = (dir, tool) => ["", ".exe", ".cmd"].some((ext) => existsSync(join(dir, tool + ext)));

/** PATH with every folder that holds a compiler removed (except `keep`, node's own), so an install that needs one fails. */
export function compilerFreePath(pathValue, keep = dirname(process.execPath), has = hasTool) {
  const dirs = pathValue.split(delimiter).filter((dir) => dir !== "" && dir !== keep && !COMPILERS.some((tool) => has(dir, tool)));
  return [keep, ...dirs].join(delimiter);
}

/** The first file called `name` on `pathValue`, as an absolute path (npm is found before the PATH is stripped). */
export function findTool(name, pathValue, has = hasTool) {
  const dir = pathValue.split(delimiter).find((d) => d !== "" && has(d, name));
  if (!dir) return undefined;
  return [".cmd", ".exe", ""].map((ext) => join(dir, name + ext)).find((f) => existsSync(f)) ?? join(dir, name);
}

/** What running the installed bin must show: a clean exit and the package's own version. */
export function runProblems(result, version) {
  const problems = [];
  if (result.error) problems.push(`sa did not start: ${result.error.message}`);
  else if (result.status !== 0) problems.push(`sa --version exited ${result.status}: ${(result.stderr ?? "").trim().slice(0, 300)}`);
  else if ((result.stdout ?? "").trim() !== version) problems.push(`sa --version printed "${(result.stdout ?? "").trim()}", expected "${version}"`);
  return problems;
}

const npmPath = findTool("npm", process.env.PATH ?? "") ?? "npm";
const npm = (args, opts) =>
  process.platform === "win32"
    ? spawnSync(`"${npmPath}"`, args.map((a) => `"${a}"`), { ...opts, shell: true, encoding: "utf8" })
    : spawnSync(npmPath, args, { ...opts, encoding: "utf8" });

/** Pack `root`, install the tarball into a fresh prefix, run the bin. Returns the problems found. */
export function installTest(root, run = npm) {
  const work = mkdtempSync(join(tmpdir(), "sa-install-"));
  try {
    const pack = run(["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: root });
    if (pack.status !== 0) return [`npm pack failed: ${(pack.stderr ?? "").trim().slice(0, 300)}`];
    const tarball = join(work, JSON.parse(pack.stdout)[0].filename);
    const prefix = join(work, "prefix");
    mkdirSync(prefix);
    const env = { ...process.env, PATH: compilerFreePath(process.env.PATH ?? "") };
    // The install runs scripts (no --ignore-scripts) so a hidden one would show; the manifest check names it.
    const install = run(["install", "--prefix", prefix, "--no-audit", "--no-fund", tarball], { cwd: work, env });
    if (install.status !== 0) return [`npm install failed: ${(install.stderr ?? "").trim().slice(0, 300)}`];
    const dir = join(prefix, "node_modules", "shadow-army");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const problems = manifestProblems(pkg);
    const bin = join(dir, pkg.bin?.sa ?? "");
    if (!pkg.bin?.sa || !existsSync(bin)) return [...problems, `the installed package has no file at its sa bin (${pkg.bin?.sa})`];
    const shim = join(prefix, "node_modules", ".bin", process.platform === "win32" ? "sa.cmd" : "sa");
    if (!existsSync(shim)) problems.push(`npm made no ${shim}`);
    return [...problems, ...runProblems(spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8", env }), pkg.version)];
  } finally {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a locked temp file must not hide the result */ }
  }
}

export function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  if (!existsSync(join(root, "dist", "cli.js"))) {
    console.error("install-test: dist/cli.js is missing; run `npm run build` first");
    return 2;
  }
  const problems = installTest(root);
  for (const p of problems) console.error(`install-test: ${p}`);
  if (problems.length === 0) console.log("install-test: the packed package installs and runs with no compiler");
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
