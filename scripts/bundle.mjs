// Packaging (spec v2 HOST-1, PO-13, D-28; M1-AC17). `npm run build` runs it after `tsc`, and `npm pack` (prepack) again:
//   1. every runtime dependency is bundled into dist/ (relative imports stay as they are, so each file keeps the
//      place its `import.meta.url` paths expect, and shared code goes into dist/chunks/, so react and ink stay single);
//   2. the mod is built at ./plugin from plugins/shadow-army: its hook bundled for Claude Code's hook loader, and a copy
//      of the runtime (dist/ and the files it reads by path) at plugin/runtime/, since Claude's marketplace cache copies
//      only plugin/ (C2);
//   3. the Windows DLL is staged beside sa-contain.ps1 at the path the checksums name (C4).
// Each output is built in a staging folder and swapped in only when complete, so a failed run leaves the last good one.
// The package then declares no `dependencies`, no install script and no binding.gyp (`packageProblems`).
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Files the package must list (PO-12, PO-19). macOS (native/darwin/sa-contain) goes here once the owner lifts the hold. */
export const REQUIRED_FILES = [
  "dist",
  "plugin",
  ".claude-plugin/marketplace.json",
  "native/linux-x64/sa-contain",
  "native/linux-arm64/sa-contain",
  "native/windows/sa-contain.ps1",
  "native/windows/SaContain.dll",
  "native/probe.mjs",
];
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
export const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/** The mod's relay path in the repository and in the plugin, which carries its own runtime. */
export const RELAY_IN_REPO = "/../../dist/v2/modRelay.js";
export const RELAY_IN_PACKAGE = "/runtime/dist/v2/modRelay.js";
/** The Node versions the bundle targets; package.json's engines must say the same floor (HOST-2). */
export const NODE_TARGET = "node22";
/** Files a complete tsc output holds (C6). */
export const ENTRIES = ["cli.js", "v2/main.js", "v2/modRelay.js"];
/** Files read by path from the package root, carried at the same paths by the plugin's runtime when present (C2). */
export const RUNTIME_FILES = ["shadow.config.json", "orchestratorDelegate.md", "rules.md", "agent.md", ...REQUIRED_FILES.filter((f) => f.startsWith("native/"))];
/** Files a built plugin must hold before it replaces the previous one (C7). */
export const PLUGIN_FILES = [".claude-plugin/plugin.json", "hooks/hooks.json", "hooks/register.js", "runtime/package.json", `runtime/dist/${ENTRIES[2]}`];
/** The DLL sa-contain.ps1 loads from beside itself, built to dist/ by build-native-windows.mjs (C4). */
export const DLL = "native/windows/SaContain.dll";

/** Problems that keep a package.json from being the release package's manifest (PO-13). */
export function packageProblems(pkg) {
  const problems = [];
  for (const field of DEPENDENCY_FIELDS) {
    if (pkg[field] && Object.keys(pkg[field]).length > 0) problems.push(`package.json declares ${field}: bundle them and list them in devDependencies`);
  }
  for (const name of INSTALL_SCRIPTS) {
    if (pkg.scripts?.[name]) problems.push(`package.json has a "${name}" script`);
  }
  if (pkg.gypfile) problems.push("package.json sets gypfile");
  if (pkg.engines?.node !== `>=${NODE_TARGET.slice(4)}`) problems.push(`package.json's engines.node must be ">=${NODE_TARGET.slice(4)}" (HOST-2)`);
  if (pkg.os || pkg.cpu) problems.push('package.json sets "os" or "cpu": the package installs anywhere (PO-13)');
  const files = pkg.files ?? [];
  for (const file of REQUIRED_FILES) {
    if (!files.includes(file)) problems.push(`package.json "files" lacks ${file}`);
  }
  return problems;
}

/** Problems in the directory marketplace: it holds the mod at ./plugin and names no other marketplace (HOST-1). */
export function marketplaceProblems(market) {
  const problems = [];
  if (typeof market?.name !== "string" || market.name === "") problems.push("marketplace.json has no name");
  if (typeof market?.owner?.name !== "string") problems.push("marketplace.json has no owner.name");
  const plugins = market?.plugins;
  if (!Array.isArray(plugins) || plugins.length !== 1) return [...problems, "marketplace.json must list exactly one plugin"];
  if (plugins[0].source !== "./plugin") problems.push('the plugin\'s source must be the string "./plugin"');
  if (plugins[0].name !== "shadow-army") problems.push('the plugin must be named "shadow-army"');
  if (market.dependencies || plugins[0].dependencies) problems.push("the mod must not depend on a marketplace plugin (HOST-1)");
  return problems;
}

/** The mod's source with its relay path moved to the package's layout; it must find the path exactly once. */
export function rewriteRelay(source) {
  const count = source.split(RELAY_IN_REPO).length - 1;
  if (count !== 1) throw new Error(`expected the relay path ${RELAY_IN_REPO} once in the mod, found ${count}`);
  return source.replace(RELAY_IN_REPO, () => RELAY_IN_PACKAGE);
}

/** hooks.json with its `.ts` modules pointed at the bundled `.js` files. */
export function rewriteHooks(hooks) {
  return { ...hooks, modules: (hooks.modules ?? []).map((m) => m.replace(/\.ts$/, ".js")) };
}

/** Module specifiers in bundled hook code that Claude Code's hook loader refuses: it loads only relative files and "claude-code" (C1). */
export function hookImportProblems(code) {
  const found = code.matchAll(/\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"']+)["']|\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g);
  return [...found].map((m) => m[1] ?? m[2]).filter((spec) => !/^\.\.?\//.test(spec) && spec !== "claude-code");
}

/** Claude Code's hook loader wants `register` exported where it is declared; esbuild lists it in a closing `export { }` (C1). */
export function inlineRegister(code) {
  const list = /\nexport \{([^}]*)\};\s*$/.exec(code);
  const names = list ? list[1].split(",").map((n) => n.trim()).filter(Boolean) : [];
  if (code.split("\nvar register = ").length !== 2 || !names.includes("register")) throw new Error("expected the mod's hook to declare and export register once");
  const rest = names.filter((n) => n !== "register");
  const tail = rest.length > 0 ? `\nexport {\n  ${rest.join(",\n  ")}\n};\n` : "\n";
  return `${code.slice(0, list.index).replace("\nvar register = ", "\nexport const register = ")}${tail}`;
}

/** Lists `.js` files under `dir`, relative, using `list` (a readdir that returns {name, isDir}). */
export function jsFiles(dir, list) {
  const out = [];
  const walk = (rel) => {
    for (const entry of list(join(dir, rel))) {
      const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDir) walk(next);
      else if (entry.name.endsWith(".js")) out.push(next);
    }
  };
  walk("");
  return out.sort();
}

const REQUIRE_BANNER = 'import { createRequire as __saRequire } from "node:module"; const require = __saRequire(import.meta.url);';

/** Marks the relative imports of our own files external; packages are bundled with their own files. */
export const relativeExternal = {
  name: "relative-external",
  setup(build) {
    build.onResolve({ filter: /^\.\.?(\/|\\|$)/ }, (args) => (args.kind === "entry-point" || /[\\/]node_modules[\\/]/.test(args.importer) ? undefined : { path: args.path, external: true }));
  },
};

/** Optional peers a bundled package loads only in a developer mode (ink's DEV=true devtools): bundled as an empty module. */
export const OPTIONAL_PEERS = ["react-devtools-core"];
export const stubOptionalPeers = {
  name: "stub-optional-peers",
  setup(build) {
    build.onResolve({ filter: new RegExp(`^(${OPTIONAL_PEERS.join("|")})$`) }, (args) => ({ path: args.path, namespace: "sa-stub" }));
    build.onLoad({ filter: /.*/, namespace: "sa-stub" }, () => ({ contents: "export default undefined;", loader: "js" }));
  },
};

const listDir = (d) => readdirSync(d, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory() }));
const isBundled = (file) => readFileSync(file, "utf8").includes(REQUIRE_BANNER);

/** Replaces `target` with the complete `staging` folder; the previous output stays until the new one is in place. */
function swap(staging, target) {
  const previous = `${target}.previous`;
  rmSync(previous, { recursive: true, force: true });
  if (existsSync(target)) renameSync(target, previous);
  renameSync(staging, target);
  rmSync(previous, { recursive: true, force: true });
}

/** Builds into `staging` with `build`, removing it on failure so only a complete folder is ever swapped in. */
async function staged(target, build) {
  const staging = `${target}.staging`;
  rmSync(staging, { recursive: true, force: true });
  try {
    await build(staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  swap(staging, target);
}

/**
 * Bundles tsc's output in dist/ into a fresh folder, so chunks of an earlier bundle never stay behind (C8). A file
 * still carrying the banner after tsc ran was left by an earlier bundle whose source is gone, and is dropped.
 */
async function bundleDist(esbuild, dist, log) {
  const all = jsFiles(dist, listDir).filter((f) => !f.startsWith("native/") && !f.startsWith("chunks/"));
  const missing = ENTRIES.filter((f) => !all.includes(f));
  if (missing.length > 0) throw new Error(`dist/ is incomplete (no ${missing.join(", ")}): run npm run build`);
  const fresh = all.filter((f) => !isBundled(join(dist, f)));
  if (fresh.length === 0) return log("dist/ is already bundled");
  const left = ENTRIES.filter((f) => !fresh.includes(f));
  if (left.length > 0) throw new Error(`dist/ is partly rebuilt (${left.join(", ")} still bundled): run npm run build`);
  await staged(dist, async (staging) => {
    await esbuild.build({
      entryPoints: fresh.map((f) => join(dist, f)), outdir: staging, outbase: dist, bundle: true, splitting: true,
      chunkNames: "chunks/[name]-[hash]", format: "esm", platform: "node", target: NODE_TARGET,
      plugins: [relativeExternal, stubOptionalPeers], banner: { js: REQUIRE_BANNER }, logLevel: "warning",
    });
    // dist/native holds scripts and binaries copied as data, never code to bundle.
    cpSync(dist, staging, { recursive: true, filter: (src) => statSync(src).isDirectory() || !src.endsWith(".js") || relative(dist, src).startsWith(`native${sep}`) });
  });
  const dropped = all.length - fresh.length;
  log(`bundled ${fresh.length} files of dist/${dropped > 0 ? `; dropped ${dropped} left by an earlier build` : ""}`);
}

/** Builds ./plugin: the mod's hook for Claude Code's loader (no Node banner, C1) and a runtime of its own (C2). */
async function buildPlugin(esbuild, cwd, pkg, log) {
  const modDir = join(cwd, "plugins", "shadow-army");
  await staged(join(cwd, "plugin"), async (out) => {
    mkdirSync(join(out, "hooks"), { recursive: true });
    cpSync(join(modDir, ".claude-plugin"), join(out, ".claude-plugin"), { recursive: true });
    // The plugin's version is the package's, so an upgraded package never leaves Claude's cache on the old runtime.
    const manifest = join(out, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, `${JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: pkg.version }, null, 2)}\n`);
    cpSync(join(modDir, "README.md"), join(out, "README.md"));
    const hooks = rewriteHooks(JSON.parse(readFileSync(join(modDir, "hooks", "hooks.json"), "utf8")));
    writeFileSync(join(out, "hooks", "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`);
    const result = await esbuild.build({
      entryPoints: [join(modDir, "hooks", "register.ts")], bundle: true, write: false, format: "esm", platform: "node",
      target: NODE_TARGET, external: ["claude-code"], outfile: join(out, "hooks", "register.js"), logLevel: "warning",
    });
    const code = inlineRegister(rewriteRelay(result.outputFiles[0].text));
    const refused = hookImportProblems(code);
    if (refused.length > 0) throw new Error(`the mod's hook imports ${refused.join(", ")}, which Claude Code's hook loader refuses`);
    writeFileSync(join(out, "hooks", "register.js"), code);
    const runtime = join(out, "runtime");
    cpSync(join(cwd, "dist"), join(runtime, "dist"), { recursive: true });
    for (const file of RUNTIME_FILES.filter((f) => existsSync(join(cwd, f)))) {
      mkdirSync(dirname(join(runtime, file)), { recursive: true });
      copyFileSync(join(cwd, file), join(runtime, file));
    }
    // The runtime's own manifest: ESM for its .js files, and the version the CLI and the preflight read.
    writeFileSync(join(runtime, "package.json"), `${JSON.stringify({ name: pkg.name, version: pkg.version, type: "module", private: true }, null, 2)}\n`);
    const absent = PLUGIN_FILES.filter((f) => !existsSync(join(out, f)));
    if (absent.length > 0) throw new Error(`the built plugin lacks ${absent.join(", ")}`);
  });
  log("built plugin/");
}

/** Stages the built DLL beside sa-contain.ps1 (C4); `pack` refuses a package that would ship the script without it. */
function stageDll(cwd, pack, log) {
  const built = join(cwd, "dist", DLL);
  if (existsSync(built)) copyFileSync(built, join(cwd, DLL));
  if (existsSync(join(cwd, DLL))) return;
  const message = `${DLL} is not built (node scripts/build-native-windows.mjs, which needs the .NET SDK): sa-contain.ps1 cannot run without it`;
  if (pack) throw new Error(message);
  log(`warning: ${message}`);
}

/**
 * The default Windows build (not pack, which assembles a release) compiles the guardian's DLL and records the shipped
 * files' checksums, so the plugin it leaves can run its guardian (C1); a missing .NET SDK fails the build.
 */
async function windowsNative(cwd, log, native, checksums) {
  const build = native ?? (await import("./build-native-windows.mjs")).main;
  if (build({ cwd, log }) !== 0) throw new Error("the Windows guardian's DLL did not build (needs the .NET SDK): sa-contain.ps1 cannot run without it");
  stageDll(cwd, true, log);
  const record = checksums ?? (await import("./write-checksums.mjs")).main;
  if (record({ cwd, log }) !== 0) throw new Error("the shipped files' checksums were not recorded");
}

export async function main({ cwd = root, log = console.log, load = (name) => import(name), pack = false, platform = process.platform, native, checksums } = {}) {
  const esbuild = await load("esbuild");
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const problems = [...packageProblems(pkg), ...marketplaceProblems(JSON.parse(readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8")))];
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const dist = join(cwd, "dist");
  if (!existsSync(dist)) throw new Error("dist/ is missing: run npm run build");
  if (platform === "win32" && !pack) await windowsNative(cwd, log, native, checksums);
  else stageDll(cwd, pack, log);
  await bundleDist(esbuild, dist, log);
  await buildPlugin(esbuild, cwd, pkg, log);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main({ pack: process.argv.includes("--pack") }).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
