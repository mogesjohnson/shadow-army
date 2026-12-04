import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMPILERS, compilerFreePath, findTool, installTest, manifestProblems, runProblems } from "./install-test.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const good = { bin: { sa: "dist/cli.js" }, scripts: { build: "tsc", prepare: "node x" } };

describe("manifestProblems", () => {
  it("accepts a package with a bin and no install-time script (prepare does not run on install)", () => {
    expect(manifestProblems(good)).toEqual([]);
  });
  it("names each install-time script and gypfile", () => {
    for (const name of ["preinstall", "install", "postinstall"]) {
      expect(manifestProblems({ ...good, scripts: { [name]: "node x" } })[0]).toContain(`"${name}"`);
    }
    expect(manifestProblems({ ...good, gypfile: true })[0]).toContain("gypfile");
  });
  it("needs an sa bin", () => {
    expect(manifestProblems({ scripts: {} })[0]).toContain('no "sa" bin');
  });
});

describe("compilerFreePath", () => {
  const has = (dir, tool) => dir === "/usr/bin" && COMPILERS.includes(tool) && tool === "cc";
  it("drops folders with a compiler and empty entries, and keeps node's folder first", () => {
    const out = compilerFreePath(["/usr/bin", "/opt/ok", "", "/node"].join(delimiter), "/node", has).split(delimiter);
    expect(out).toEqual(["/node", "/opt/ok"]);
  });
  it("findTool returns the first folder holding the tool", () => {
    const seen = (dir, tool) => tool === "npm" && dir === "/b";
    expect(findTool("npm", ["/a", "/b", "/c"].join(delimiter), seen)).toMatch(/b[\\/]npm/);
    expect(findTool("npm", "/a", seen)).toBeUndefined();
  });
});

describe("runProblems", () => {
  it("passes a clean run that prints the version", () => {
    expect(runProblems({ status: 0, stdout: "0.1.0\n" }, "0.1.0")).toEqual([]);
  });
  it("reports a spawn error, a failed exit and a wrong version", () => {
    expect(runProblems({ error: new Error("ENOENT") }, "1")[0]).toContain("did not start");
    expect(runProblems({ status: 1, stderr: "boom" }, "1")[0]).toContain("exited 1: boom");
    expect(runProblems({ status: 0, stdout: "2\n" }, "1")[0]).toContain('expected "1"');
  });
});

describe("installTest with a fake npm", () => {
  const fake = (steps) => (args) => steps[args[0]](args);
  it("stops at a failed pack and a failed install, naming the step", () => {
    expect(installTest(root, fake({ pack: () => ({ status: 1, stderr: "no" }) }))[0]).toContain("npm pack failed");
    const pack = () => ({ status: 0, stdout: JSON.stringify([{ filename: "x.tgz" }]) });
    expect(installTest(root, fake({ pack, install: () => ({ status: 1, stderr: "E404" }) }))[0]).toContain("npm install failed: E404");
  });
  it("reports an installed package whose bin file is missing", () => {
    const pack = () => ({ status: 0, stdout: JSON.stringify([{ filename: "x.tgz" }]) });
    const install = (args) => {
      const dir = join(args[args.indexOf("--prefix") + 1], "node_modules", "shadow-army");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ ...good, version: "1.0.0", scripts: { postinstall: "x" } }));
      return { status: 0 };
    };
    const problems = installTest(root, fake({ pack, install }));
    expect(problems.some((p) => p.includes('"postinstall"'))).toBe(true);
    expect(problems.some((p) => p.includes("no file at its sa bin"))).toBe(true);
  });
});

// The real thing: needs `npm run build` done and network for the runtime dependencies.
describe.skipIf(process.env.SA_INSTALL_TEST !== "1")("installTest, real pack and install", () => {
  it("installs the packed package into an empty prefix and runs sa --version", () => {
    expect(installTest(root)).toEqual([]);
  }, 300_000);
});
