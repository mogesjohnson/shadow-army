import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  RELAY_IN_PACKAGE, RELAY_IN_REPO, REQUIRED_FILES, hookImportProblems, inlineRegister, jsFiles, main, marketplaceProblems, packageProblems,
  rewriteHooks, rewriteRelay,
} from "./bundle.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => JSON.parse(readFileSync(join(repo, name), "utf8"));
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** tsc's output: the CLI, the post office, and a relay that reads a package file by path. */
const TSC_OUTPUT = {
  "dist/cli.js": '#!/usr/bin/env node\nimport { greet } from "tiny";\nimport { helper } from "./v2/helper.js";\nconsole.log(greet(helper()));\n',
  "dist/v2/helper.js": 'import { greet } from "tiny";\nexport const helper = () => greet("x");\n',
  "dist/v2/main.js": 'import { helper } from "./helper.js";\nexport const office = helper;\n',
  "dist/v2/modRelay.js": 'import { readFileSync } from "node:fs";\nimport { greet } from "tiny";\nconsole.log(greet(JSON.parse(readFileSync(new URL("../../shadow.config.json", import.meta.url), "utf8")).x));\n',
};

/** A small package: tsc's output, one npm dependency with an internal import, the files read by path, and the mod. */
function fixture(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-bundle-"));
  dirs.push(dir);
  const files = {
    "package.json": JSON.stringify({ ...read("package.json"), ...extra }),
    ".claude-plugin/marketplace.json": readFileSync(join(repo, ".claude-plugin/marketplace.json"), "utf8"),
    ...TSC_OUTPUT,
    "shadow.config.json": '{"x":"relay"}',
    "native/windows/sa-contain.ps1": "ps1\n",
    "native/probe.mjs": "probe\n",
    "dist/native/windows/SaContain.dll": "dll",
    "dist/native/windows/probe.js": "throw new Error('data, not code');\n",
    "node_modules/tiny/package.json": '{"name":"tiny","type":"module","exports":"./index.js"}',
    "node_modules/tiny/index.js": 'import { word } from "./word.js";\nexport const greet = (n) => word + n;\n',
    "node_modules/tiny/word.js": 'export const word = "hi ";\n',
    "plugins/shadow-army/.claude-plugin/plugin.json": '{"name":"shadow-army"}',
    "plugins/shadow-army/README.md": "mod\n",
    "plugins/shadow-army/hooks/hooks.json": '{"modules":["./register.ts"]}',
    "plugins/shadow-army/hooks/register.ts": `import { greet } from "tiny";\nexport const card = greet("a");\nexport const register = (root) => \`\${root}${RELAY_IN_REPO}\`;\n`,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

describe("the repository's own manifests (HOST-1, PO-13)", () => {
  it("package.json declares no dependencies, no install script, and lists what ships", () => {
    expect(packageProblems(read("package.json"))).toEqual([]);
  });
  it("marketplace.json is a directory marketplace for ./plugin", () => {
    expect(marketplaceProblems(read(".claude-plugin/marketplace.json"))).toEqual([]);
  });
  it("lists no macOS binary while the hold stands", () => {
    expect(REQUIRED_FILES.some((f) => f.includes("darwin"))).toBe(false);
  });
});

describe("packageProblems", () => {
  const good = { files: REQUIRED_FILES, scripts: {}, engines: { node: ">=22" } };
  it("accepts a clean manifest", () => expect(packageProblems(good)).toEqual([]));
  it.each(["dependencies", "optionalDependencies", "peerDependencies"])("refuses %s", (field) => {
    expect(packageProblems({ ...good, [field]: { zod: "^4" } })).toEqual([expect.stringContaining(field)]);
  });
  it.each(["preinstall", "install", "postinstall"])("refuses a %s script", (name) => {
    expect(packageProblems({ ...good, scripts: { [name]: "node x" } })).toEqual([expect.stringContaining(name)]);
  });
  it("refuses gypfile, os and cpu", () => {
    expect(packageProblems({ ...good, gypfile: true, os: ["win32"] })).toHaveLength(2);
  });
  it("names each required file the list lacks", () => {
    expect(packageProblems({ ...good, files: ["dist"] })).toHaveLength(REQUIRED_FILES.length - 1);
  });
});

describe("marketplaceProblems", () => {
  const good = read(".claude-plugin/marketplace.json");
  it("refuses a plugin from another place, a second plugin, and a dependency", () => {
    expect(marketplaceProblems({ ...good, plugins: [{ name: "shadow-army", source: { source: "github", repo: "x/y" } }] })).toHaveLength(1);
    expect(marketplaceProblems({ ...good, plugins: [good.plugins[0], good.plugins[0]] })).toHaveLength(1);
    expect(marketplaceProblems({ ...good, dependencies: ["other"] })).toHaveLength(1);
    expect(marketplaceProblems({})).toHaveLength(3);
  });
});

describe("rewrites", () => {
  it("moves the relay path once, and fails when it is not found exactly once", () => {
    expect(rewriteRelay(`a${RELAY_IN_REPO}b`)).toBe(`a${RELAY_IN_PACKAGE}b`);
    expect(() => rewriteRelay("none")).toThrow(/found 0/);
    expect(() => rewriteRelay(RELAY_IN_REPO + RELAY_IN_REPO)).toThrow(/found 2/);
  });
  it("points hook modules at the bundled js", () => {
    expect(rewriteHooks({ modules: ["./register.ts"], other: 1 })).toEqual({ modules: ["./register.js"], other: 1 });
  });
  it("lists js files sorted", () => {
    const tree = { "": [{ name: "b.js" }, { name: "v", isDir: true }, { name: "a.txt" }], v: [{ name: "c.js" }] };
    expect(jsFiles("", (d) => tree[d.replace(/^[\\/]/, "")] ?? tree[""])).toEqual(["b.js", "v/c.js"]);
  });
});

describe("main", () => {
  it("bundles the dependency into dist, keeps relative imports, builds ./plugin, and is safe to rerun", async () => {
    const dir = fixture({ dependencies: undefined });
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    delete pkg.dependencies;
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    const lines = [];
    await main({ cwd: dir, platform: "linux", log: (l) => lines.push(l) });
    const cli = readFileSync(join(dir, "dist/cli.js"), "utf8");
    expect(cli.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(cli).not.toMatch(/from "tiny"/);
    expect(cli).toContain('"./v2/helper.js"');
    expect(readFileSync(join(dir, "dist/native/windows/probe.js"), "utf8")).toContain("data, not code");
    expect(readFileSync(join(dir, "plugin/hooks/register.js"), "utf8")).toContain(RELAY_IN_PACKAGE);
    expect(JSON.parse(readFileSync(join(dir, "plugin/hooks/hooks.json"), "utf8")).modules).toEqual(["./register.js"]);
    expect(readFileSync(join(dir, "plugin/.claude-plugin/plugin.json"), "utf8")).toContain("shadow-army");
    const first = readFileSync(join(dir, "dist/v2/helper.js"), "utf8");
    await main({ cwd: dir, platform: "linux", log: (l) => lines.push(l) });
    expect(readFileSync(join(dir, "dist/v2/helper.js"), "utf8")).toBe(first);
    expect(lines).toContain("dist/ is already bundled");
  });
  it("refuses a package that still declares dependencies, before it writes anything", async () => {
    const dir = fixture({ dependencies: { tiny: "1" } });
    await expect(main({ cwd: dir, platform: "linux", log: () => {} })).rejects.toThrow(/declares dependencies/);
    expect(readFileSync(join(dir, "dist/cli.js"), "utf8")).toContain('from "tiny"');
  });
  it("fails when dist/ is missing", async () => {
    const dir = fixture();
    rmSync(join(dir, "dist"), { recursive: true });
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    delete pkg.dependencies;
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    await expect(main({ cwd: dir, platform: "linux", log: () => {} })).rejects.toThrow(/dist\/ is missing/);
  });
});

describe("hook checks (C1)", () => {
  it("names the imports Claude Code's hook loader refuses", () => {
    const code = 'import { a } from "./a.js";\nimport "claude-code";\nimport { createRequire } from "node:module";\nconst b = await import("fs");\nrequire("zod");\n';
    expect(hookImportProblems(code)).toEqual(["node:module", "fs", "zod"]);
  });
  it("exports register where it is declared and keeps the other exports", () => {
    const code = "var card = 1;\nvar register = (on) => {\n};\nexport {\n  card,\n  register\n};\n";
    expect(inlineRegister(code)).toBe("var card = 1;\nexport const register = (on) => {\n};\nexport {\n  card\n};\n");
    expect(() => inlineRegister("var card = 1;\nexport {\n  card\n};\n")).toThrow(/register once/);
  });
  it("refuses an engines floor below the bundle's target (C9)", () => {
    expect(packageProblems({ files: REQUIRED_FILES, engines: { node: ">=20" } })).toEqual([expect.stringContaining("engines.node")]);
  });
});

describe("main's outputs", () => {
  const run = (dir, options = {}) => main({ cwd: dir, platform: "linux", log: () => {}, ...options });
  const chunks = (dir) => readdirSync(join(dir, "dist/chunks")).sort();

  it("builds a plugin that runs its relay from Claude's cache, with only plugin/ copied (C1, C2)", async () => {
    const dir = fixture();
    await run(dir);
    const hook = readFileSync(join(dir, "plugin/hooks/register.js"), "utf8");
    expect(hook).not.toContain("node:module");
    expect(hook).toContain("export const register =");
    expect(JSON.parse(readFileSync(join(dir, "plugin/.claude-plugin/plugin.json"), "utf8")).version).toBe(read("package.json").version);
    const cache = mkdtempSync(join(tmpdir(), "sa-cache-"));
    dirs.push(cache);
    cpSync(join(dir, "plugin"), join(cache, "shadow-army"), { recursive: true });
    const { register } = await import(pathToFileURL(join(cache, "shadow-army/hooks/register.js")).href);
    const relay = register(join(cache, "shadow-army"));
    expect(execFileSync(process.execPath, [relay], { encoding: "utf8" }).trim()).toBe("hi relay");
    expect(readFileSync(join(dir, "native/windows/SaContain.dll"), "utf8")).toBe("dll");
  });

  it("refuses a partial dist/ and keeps the previous plugin (C6)", async () => {
    const dir = fixture();
    await run(dir);
    rmSync(join(dir, "dist/v2/modRelay.js"));
    await expect(run(dir)).rejects.toThrow(/dist\/ is incomplete \(no v2\/modRelay.js\)/);
    expect(existsSync(join(dir, "plugin/runtime/dist/v2/modRelay.js"))).toBe(true);
  });

  it("keeps the previous plugin when the hook's bundle fails (C7)", async () => {
    const dir = fixture();
    await run(dir);
    const before = readFileSync(join(dir, "plugin/hooks/register.js"), "utf8");
    const real = await import("esbuild");
    const load = async () => ({ build: (o) => (o.entryPoints[0].endsWith("register.ts") ? Promise.reject(new Error("hook failed")) : real.build(o)) });
    await expect(run(dir, { load })).rejects.toThrow(/hook failed/);
    expect(readFileSync(join(dir, "plugin/hooks/register.js"), "utf8")).toBe(before);
    expect(existsSync(join(dir, "plugin.staging"))).toBe(false);
  });

  it("leaves no chunk of an earlier build after tsc reruns (C8)", async () => {
    const dir = fixture();
    await run(dir);
    const first = chunks(dir);
    writeFileSync(join(dir, "node_modules/tiny/word.js"), 'export const word = "hello ";\n');
    for (const [name, text] of Object.entries(TSC_OUTPUT)) writeFileSync(join(dir, name), text);
    await run(dir);
    expect(chunks(dir)).toHaveLength(first.length);
    expect(chunks(dir)).not.toEqual(first);
  });

  it("refuses to pack sa-contain.ps1 without its DLL (C4)", async () => {
    const dir = fixture();
    rmSync(join(dir, "dist/native/windows/SaContain.dll"));
    await expect(run(dir, { pack: true })).rejects.toThrow(/SaContain.dll is not built/);
  });

  it("packs the plugin's runtime, the script with its DLL, and the probe (C2, C4, C5)", async () => {
    const dir = fixture();
    await run(dir);
    const [report] = JSON.parse(execSync("npm pack --dry-run --json --ignore-scripts", { cwd: dir, encoding: "utf8" }));
    const files = report.files.map((f) => f.path);
    for (const name of ["native/windows/sa-contain.ps1", "native/windows/SaContain.dll", "native/probe.mjs", "plugin/hooks/register.js", "plugin/runtime/dist/v2/modRelay.js", "plugin/runtime/native/windows/SaContain.dll"]) {
      expect(files).toContain(name);
    }
  }, 60_000);

  it("builds the DLL and records the checksums before it bundles, on Windows (C1)", async () => {
    const dir = fixture();
    rmSync(join(dir, "dist/native/windows/SaContain.dll"));
    const steps = [];
    const native = ({ cwd }) => {
      steps.push("native");
      writeFileSync(join(cwd, "dist/native/windows/SaContain.dll"), "built dll");
      return 0;
    };
    const checksums = ({ cwd }) => {
      steps.push(`record:${readFileSync(join(cwd, "native/windows/SaContain.dll"), "utf8")}`);
      return 0;
    };
    await run(dir, { platform: "win32", native, checksums });
    expect(steps).toEqual(["native", "record:built dll"]);
    expect(readFileSync(join(dir, "plugin/runtime/native/windows/SaContain.dll"), "utf8")).toBe("built dll");
  });

  it("fails the Windows build when the DLL or the record cannot be made, leaving no plugin (C1)", async () => {
    const dir = fixture();
    await expect(run(dir, { platform: "win32", native: () => 1, checksums: () => 0 })).rejects.toThrow(/DLL did not build/);
    await expect(run(dir, { platform: "win32", native: () => 0, checksums: () => 1 })).rejects.toThrow(/checksums were not recorded/);
    expect(existsSync(join(dir, "plugin"))).toBe(false);
  });

  it("records the checksums again in a bundle that already ran, whatever quotes esbuild gave the record (review 187 C1)", async () => {
    const dir = fixture();
    const module = "dist/v2/contain/checksums.js";
    mkdirSync(join(dir, "dist/v2/contain"), { recursive: true });
    writeFileSync(join(dir, module), 'const RECORDED = "sa-checksums:{}";\nexport const CHECKSUMS = JSON.parse(RECORDED.slice(13));\n');
    const native = () => 0;
    const { main: record } = await import("./write-checksums.mjs");
    const checksums = (options) => record({ ...options, error: (line) => { throw new Error(line); } });
    const sums = async () => (await import(`${pathToFileURL(join(dir, module)).href}?${Date.now()}`)).CHECKSUMS;
    await run(dir, { platform: "win32", native, checksums });
    const first = await sums();
    expect(Object.keys(first)).toEqual(["native/windows/sa-contain.ps1", "native/windows/SaContain.dll"]);
    writeFileSync(join(dir, "dist/native/windows/SaContain.dll"), "rebuilt dll");
    await run(dir, { platform: "win32", native, checksums });
    const second = await sums();
    expect(second["native/windows/SaContain.dll"]).not.toBe(first["native/windows/SaContain.dll"]);
    expect(second["native/windows/sa-contain.ps1"]).toBe(first["native/windows/sa-contain.ps1"]);
  });

  it("leaves the native build to the release on pack and off Windows (C1)", async () => {
    const dir = fixture();
    const native = () => { throw new Error("must not run"); };
    await run(dir, { platform: "win32", pack: true, native });
    await run(dir, { platform: "linux", native });
  });
});
