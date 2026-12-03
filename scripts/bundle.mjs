// Packaging (spec v2 HOST-1, PO-13, D-28; M1-AC17). Run it after `tsc` and before `npm pack`:
//   1. every runtime dependency is bundled into dist/ (relative imports stay as they are, so each file keeps the
//      place its `import.meta.url` paths expect, and shared code goes into chunk files, so react and ink stay single);
//   2. the mod is built at ./plugin from plugins/shadow-army: its code bundled, its relay path pointed at this
//      package's dist/ (the repository keeps the mod two folders down, the package one).
// The package then declares no `dependencies`, no install script and no binding.gyp (`packageProblems`).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
];
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
export const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/** The mod's relay path in the repository and in the package. */
export const RELAY_IN_REPO = "/../../dist/v2/modRelay.js";
export const RELAY_IN_PACKAGE = "/../dist/v2/modRelay.js";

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

export async function main({ cwd = root, log = console.log, load = (name) => import(name) } = {}) {
  const { readdirSync } = await import("node:fs");
  const esbuild = await load("esbuild");
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const problems = [...packageProblems(pkg), ...marketplaceProblems(JSON.parse(readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8")))];
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const dist = join(cwd, "dist");
  if (!existsSync(dist)) throw new Error("dist/ is missing: run tsc first");
  const entries = jsFiles(dist, (d) => readdirSync(d, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory() })));
  // dist/native holds scripts copied as data, never code to bundle.
  // A file that already starts with the banner was bundled by an earlier run: bundling it again would nest the banner.
  const code = entries
    .filter((f) => !f.startsWith("native/"))
    .map((f) => join(dist, f))
    .filter((f) => !readFileSync(f, "utf8").includes(REQUIRE_BANNER));
  await esbuild.build({
    entryPoints: code, outdir: dist, outbase: dist, allowOverwrite: true, bundle: true, splitting: true,
    format: "esm", platform: "node", target: "node20", plugins: [relativeExternal, stubOptionalPeers], banner: { js: REQUIRE_BANNER },
    logLevel: "warning",
  });
  log(`bundled ${code.length} files of dist/`);

  const modDir = join(cwd, "plugins", "shadow-army");
  const out = join(cwd, "plugin");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "hooks"), { recursive: true });
  cpSync(join(modDir, ".claude-plugin"), join(out, ".claude-plugin"), { recursive: true });
  cpSync(join(modDir, "README.md"), join(out, "README.md"));
  const hooks = rewriteHooks(JSON.parse(readFileSync(join(modDir, "hooks", "hooks.json"), "utf8")));
  writeFileSync(join(out, "hooks", "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`);
  const result = await esbuild.build({
    entryPoints: [join(modDir, "hooks", "register.ts")], bundle: true, write: false, format: "esm", platform: "node",
    target: "node20", outfile: join(out, "hooks", "register.js"), banner: { js: REQUIRE_BANNER }, logLevel: "warning",
  });
  writeFileSync(join(out, "hooks", "register.js"), rewriteRelay(result.outputFiles[0].text));
  log("built plugin/");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
