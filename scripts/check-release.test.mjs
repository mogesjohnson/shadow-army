import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bundledPackages, compareToSums, checkAdvisories, checkLicenses, compareTrees, DEFAULT_LICENSES, formatSums, hashTree, licenseAllowed, listFiles, main, parseSums, releaseNotesList, SUMS_NAME, verifySums } from "./check-release.mjs";

const dirs = [];
function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "sa-release-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("byte-identical builds (PO-20)", () => {
  it("accepts two equal trees", () => {
    const a = tree({ "bin/helper": "x", "dist/cli.js": "y" });
    const b = tree({ "bin/helper": "x", "dist/cli.js": "y" });
    expect(compareTrees(hashTree(a), hashTree(b))).toEqual([]);
  });

  it("names a differing, a missing and an extra file", () => {
    const a = tree({ same: "s", diff: "1", gone: "g" });
    const b = tree({ same: "s", diff: "2", extra: "e" });
    expect(compareTrees(hashTree(a), hashTree(b))).toEqual([
      "diff: differs between builds",
      "gone: only in the first build",
      "extra: only in the second build",
    ]);
  });

  it("lists nested files with forward slashes and leaves SHA256SUMS out", () => {
    const dir = tree({ "a/b/c.bin": "1", [SUMS_NAME]: "" });
    expect(listFiles(dir)).toEqual(["a/b/c.bin"]);
  });
});

describe("SHA256SUMS (PO-20)", () => {
  it("round-trips: written sums verify", () => {
    const dir = tree({ "bin/h": "one", "z.dll": "two" });
    writeFileSync(join(dir, SUMS_NAME), formatSums(hashTree(dir)));
    expect(verifySums(dir)).toEqual([]);
  });

  it("writes LF lines, sorted, in sha256sum format", () => {
    const text = formatSums(new Map([["b", "2".repeat(64)], ["a", "1".repeat(64)]]));
    expect(text).toBe(`${"1".repeat(64)}  a\n${"2".repeat(64)}  b\n`);
  });

  it("fails a changed, an added, a removed file and a missing sums file", () => {
    const dir = tree({ a: "1", b: "2" });
    expect(verifySums(dir)).toEqual([`${SUMS_NAME} is missing from ${dir}`]);
    writeFileSync(join(dir, SUMS_NAME), formatSums(hashTree(dir)));
    writeFileSync(join(dir, "a"), "tampered");
    writeFileSync(join(dir, "c"), "new");
    rmSync(join(dir, "b"));
    expect(verifySums(dir).sort()).toEqual([
      `a: does not match ${SUMS_NAME}`,
      `b: listed in ${SUMS_NAME} but not shipped`,
      `c: shipped but not in ${SUMS_NAME}`,
    ]);
  });

  it("reports malformed and duplicate lines instead of skipping them", () => {
    const h = "a".repeat(64);
    const { hashes, problems } = parseSums(`${h}  f\r\nnonsense\n${h}  f\n`);
    expect(hashes.size).toBe(1);
    expect(problems).toEqual([`${SUMS_NAME} line 2: not "<sha256>  <path>"`, `${SUMS_NAME} line 3: f listed twice`]);
  });
});

describe("bundled dependencies (PO-13, PO-20)", () => {
  const lock = {
    packages: {
      "": { name: "shadow-army" },
      "node_modules/zod": { version: "4.6.5", license: "MIT" },
      "node_modules/@scope/pkg": { version: "1.0.0", license: "ISC" },
      "node_modules/vitest": { version: "5.0.3", license: "MIT", dev: true },
      "node_modules/a/node_modules/nested": { version: "2.0.0", license: "GPL-3.0" },
    },
  };

  it("takes only non-dev packages, with scoped and nested names", () => {
    expect(bundledPackages(lock).map((p) => p.name)).toEqual(["@scope/pkg", "nested", "zod"]);
  });

  it("fails a planted license off the allowlist and a missing license", () => {
    const planted = [...bundledPackages(lock), { name: "mystery", version: "1.0.0", license: "UNKNOWN" }];
    expect(checkLicenses(planted)).toEqual([
      "nested@2.0.0: license GPL-3.0 is not on the allowlist",
      "mystery@1.0.0: license UNKNOWN is not on the allowlist",
    ]);
  });

  it("reads SPDX expressions: OR needs one allowed side, AND needs both", () => {
    expect(licenseAllowed("(MIT OR GPL-3.0)", DEFAULT_LICENSES)).toBe(true);
    expect(licenseAllowed("MIT AND GPL-3.0", DEFAULT_LICENSES)).toBe(false);
  });

  it("fails a planted advisory in a bundled package but not in a build-only tool", () => {
    const bundled = bundledPackages(lock);
    const audit = { vulnerabilities: { zod: { severity: "high" }, vitest: { severity: "critical" } } };
    expect(checkAdvisories(audit, bundled)).toEqual(["zod: high advisory"]);
    expect(checkAdvisories({ vulnerabilities: { vitest: { severity: "critical" } } }, bundled)).toEqual([]);
  });

  it("fails closed on a mixed AND/OR license with grouping and on a broken audit report", () => {
    expect(licenseAllowed("(MIT OR ISC) AND GPL-3.0-only", DEFAULT_LICENSES)).toBe(false);
    const bundled = bundledPackages(lock);
    expect(checkAdvisories({ error: { code: "ENOAUDIT" } }, bundled)).toHaveLength(1);
    expect(checkAdvisories({}, bundled)).toHaveLength(1);
  });

  it("lists every bundled dependency with version and license for the notes", () => {
    expect(releaseNotesList(bundledPackages(lock).slice(0, 1))).toBe("- @scope/pkg 1.0.0 (ISC)\n");
  });
});

describe("command line (M1-AC21)", () => {
  const lockFile = (dir, packages) => {
    const f = join(dir, "lock.json");
    writeFileSync(f, JSON.stringify({ packages: { "": {}, ...packages } }));
    return f;
  };
  const noVulns = (dir) => {
    const f = join(dir, "none.json");
    writeFileSync(f, JSON.stringify({ vulnerabilities: {} }));
    return ["--audit", f];
  };
  const node = (script) => [process.execPath, "-e", script];
  const good = 'require("fs").writeFileSync(process.env.SA_RELEASE_OUT+"/bin","same")';
  const flaky = 'require("fs").writeFileSync(process.env.SA_RELEASE_OUT+"/bin",String(Math.random()))';

  it("passes a reproducible build, writes and verifies SHA256SUMS and the notes list", () => {
    const dir = tree({});
    const lock = lockFile(dir, { "node_modules/zod": { version: "4", license: "MIT" } });
    expect(main(["--out", join(dir, "o"), "--lock", lock, ...noVulns(dir), "--", ...node(good)])).toBe(0);
    expect(verifySums(join(dir, "o", "build-1"))).toEqual([]);
  });

  it("fails a build that is not byte-identical, and one that exits non-zero", () => {
    const dir = tree({});
    const lock = lockFile(dir, {});
    expect(main(["--out", join(dir, "o"), "--lock", lock, ...noVulns(dir), "--", ...node(flaky)])).toBe(1);
    expect(main(["--out", join(dir, "o"), "--lock", lock, ...noVulns(dir), "--", ...node("process.exit(3)")])).toBe(1);
  });

  it("fails a planted license and a planted advisory but not a dev-only advisory", () => {
    const dir = tree({});
    const audit = (v) => {
      const f = join(dir, "a.json");
      writeFileSync(f, JSON.stringify({ vulnerabilities: v }));
      return f;
    };
    const bad = lockFile(dir, { "node_modules/gpl": { version: "1", license: "GPL-3.0" } });
    expect(main(["--out", join(dir, "o"), "--lock", bad, ...noVulns(dir), "--", ...node(good)])).toBe(1);
    const ok = lockFile(dir, { "node_modules/zod": { version: "4", license: "MIT" }, "node_modules/tool": { version: "1", license: "MIT", dev: true } });
    expect(main(["--out", join(dir, "o"), "--lock", ok, "--audit", audit({ zod: { severity: "high" } }), "--", ...node(good)])).toBe(1);
    expect(main(["--out", join(dir, "o"), "--lock", ok, "--audit", audit({ tool: { severity: "high" } }), "--", ...node(good)])).toBe(0);
  });

  it("prints usage and exits 2 without a build command or an audit file", () => {
    expect(main(["--out", "x"])).toBe(2);
    expect(main(["--out", "x", "--", "node"])).toBe(2);
  });

  it("fails a build that writes nothing", () => {
    const dir = tree({});
    const lock = lockFile(dir, {});
    expect(main(["--out", join(dir, "o"), "--lock", lock, ...noVulns(dir), "--", ...node("0")])).toBe(1);
  });

  it("checks a SHA256SUMS the build wrote itself instead of overwriting it", () => {
    const dir = tree({});
    const lock = lockFile(dir, {});
    const bad = 'const fs=require("fs"),o=process.env.SA_RELEASE_OUT;fs.writeFileSync(o+"/bin","x");fs.writeFileSync(o+"/SHA256SUMS","a".repeat(64)+"  bin\\n")';
    expect(main(["--out", join(dir, "o"), "--lock", lock, ...noVulns(dir), "--", ...node(bad)])).toBe(1);
  });

  it("compares the built files with the post office's table and the CI run's sums", () => {
    const built = new Map([["bin", "a".repeat(64)]]);
    expect(compareToSums("CI", `${"a".repeat(64)}  bin\n`, built)).toEqual([]);
    expect(compareToSums("CI", `${"b".repeat(64)}  bin\n`, built)).toEqual(["CI: bin: differs between builds"]);
    const dir = tree({});
    const lock = lockFile(dir, {});
    const stale = join(dir, "emb");
    writeFileSync(stale, `${"b".repeat(64)}  bin\n`);
    expect(main(["--out", join(dir, "o"), "--lock", lock, ...noVulns(dir), "--embedded", stale, "--", ...node(good)])).toBe(1);
  });
});
