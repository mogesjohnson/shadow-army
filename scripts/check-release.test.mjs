import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compareTrees, formatSums, hashTree, listFiles, parseSums, SUMS_NAME, verifySums } from "./check-release.mjs";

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
