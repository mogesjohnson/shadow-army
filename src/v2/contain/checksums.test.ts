import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHECKSUMS, LAUNCHER, LAUNCHER_SUM, MARKER, SHIPPED, parseLauncherSum, parseRecorded, sha256, verifyLauncher, verifyShipped } from "./checksums.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A package root holding the given files. */
function pkg(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sa-checksums-"));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const helper = "native/linux-x64/sa-contain" as const;
const script = "native/windows/sa-contain.ps1" as const;
const dll = "native/windows/SaContain.dll" as const;
const sum = (text: string) => sha256(Buffer.from(text));

describe("parseRecorded", () => {
  it("keeps only shipped names with 64-hex digests", () => {
    const good = sum("x");
    const recorded = parseRecorded(MARKER + JSON.stringify({
      [helper]: good,
      [script]: "ABC",
      "native/other": good,
      ["__proto__"]: good,
    }));
    expect({ ...recorded }).toEqual({ [helper]: good });
    expect(Object.isFrozen(recorded)).toBe(true);
  });

  it("gives no sums for a missing marker, bad JSON or a non-object", () => {
    for (const literal of ["{}", `${MARKER}{`, `${MARKER}[1]`, `${MARKER}null`, `${MARKER}"s"`]) {
      expect(Object.keys(parseRecorded(literal))).toEqual([]);
    }
  });

  it("holds no sums in source, so an unbuilt checkout refuses every file (PO-13)", () => {
    expect(Object.keys(CHECKSUMS)).toEqual([]);
  });
});

describe("verifyShipped (PO-14 step 2)", () => {
  it("passes when every file matches its recorded SHA-256", async () => {
    const root = pkg({ [script]: "script", [dll]: "dll" });
    const sums = { [script]: sum("script"), [dll]: sum("dll") };
    expect(await verifyShipped([script, dll], { root, sums })).toBeNull();
  });

  it("refuses a changed file and names it", async () => {
    const root = pkg({ [script]: "script", [dll]: "tampered" });
    const sums = { [script]: sum("script"), [dll]: sum("dll") };
    expect(await verifyShipped([script, dll], { root, sums })).toEqual({ cause: "changed", file: dll });
  });

  it("refuses a file with no recorded sum", async () => {
    const root = pkg({ [helper]: "helper" });
    expect(await verifyShipped([helper], { root, sums: {} }))
      .toEqual({ cause: "cannot-run", detail: `${helper} has no recorded checksum` });
  });

  it("does not take a sum from the prototype chain", async () => {
    const root = pkg({ [helper]: "helper" });
    const sums = Object.create({ [helper]: sum("helper") }) as Record<string, string>;
    expect(await verifyShipped([helper], { root, sums }))
      .toEqual({ cause: "cannot-run", detail: `${helper} has no recorded checksum` });
  });

  it("stops reading when the check is aborted (PO-14's 10 s)", async () => {
    const controller = new AbortController();
    const read = (_: string, { signal }: { signal?: AbortSignal }) => new Promise<Uint8Array>((_r, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
    const pending = verifyShipped([helper], { root: "/x", sums: { [helper]: sum("h") }, read, signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ cause: "cannot-run", detail: `${helper}'s checksum check was stopped` });
  });

  it("reports a missing file as one that can't run", async () => {
    const root = pkg({});
    expect(await verifyShipped([helper], { root, sums: { [helper]: sum("helper") } }))
      .toEqual({ cause: "cannot-run", detail: `${helper} is missing` });
  });

  it("reports a read error with its code", async () => {
    const read = async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
    expect(await verifyShipped([helper], { root: "/x", sums: { [helper]: sum("h") }, read }))
      .toEqual({ cause: "cannot-run", detail: `${helper} can't be read (EACCES)` });
  });

  it("hashes again on every call, so a file replaced while running is refused (PO-13)", async () => {
    const root = pkg({ [helper]: "v1" });
    const sums = { [helper]: sum("v1") };
    expect(await verifyShipped([helper], { root, sums })).toBeNull();
    writeFileSync(join(root, helper), "v2");
    expect(await verifyShipped([helper], { root, sums })).toEqual({ cause: "changed", file: helper });
  });

  it("stops at the first failure", async () => {
    const root = pkg({ [dll]: "dll" });
    const result = await verifyShipped([script, dll], { root, sums: { [script]: sum("s"), [dll]: sum("dll") } });
    expect(result).toEqual({ cause: "cannot-run", detail: `${script} is missing` });
  });

  it("lists PO-12's helpers and PO-19's script and DLL", () => {
    expect([...SHIPPED].sort()).toEqual([
      "native/darwin/sa-contain",
      "native/linux-arm64/sa-contain",
      "native/linux-x64/sa-contain",
      "native/windows/SaContain.dll",
      "native/windows/sa-contain.ps1",
    ]);
  });
});

describe("the Windows launcher's sum (PO-13, PO-14 step 2)", () => {
  const digest = "a".repeat(64);

  it("reads a recorded 64-hex sum, and nothing else", () => {
    expect(parseLauncherSum(`sa-launcher:${digest}`)).toBe(digest);
    for (const bad of ["sa-launcher:none", "sa-launcher:", `sa-launcher:${digest}0`, `sa-launcher:${"A".repeat(64)}`, `x sa-launcher:${digest}`, digest]) expect(parseLauncherSum(bad)).toBeUndefined();
  });

  it("is recorded in no source: an unbuilt checkout has no sum, so the launcher is refused", () => {
    expect(LAUNCHER_SUM).toBeUndefined();
    expect(LAUNCHER).toBe("dist/native/windows/shadow-supervisor.exe");
  });

  it("is checked on its own sum: a planted launcher or a missing sum is refused, even with a record rewritten to match", async () => {
    const root = pkg({ [LAUNCHER]: "MZ launcher" });
    const sums = { [LAUNCHER]: sum("MZ launcher") };
    expect(await verifyLauncher({ root, sums })).toBeNull();
    expect(await verifyLauncher({ root, sums: { [LAUNCHER]: sum("MZ planted") } })).toEqual({ cause: "changed", file: LAUNCHER });
    expect(await verifyLauncher({ root })).toMatchObject({ cause: "cannot-run", detail: expect.stringContaining("no recorded checksum") });
    expect(await verifyLauncher({ root: pkg({}), sums })).toMatchObject({ cause: "cannot-run", detail: expect.stringContaining("is missing") });
  });

  it("is set by the build script in the one literal, and a second or missing literal throws", async () => {
    const script = "../../../scripts/build-windows-launcher.mjs";
    const { embedLauncherSum } = await import(/* @vite-ignore */ script) as { embedLauncherSum(code: string, digest: string): string };
    const code = 'a = parseLauncherSum("sa-launcher:none"); m = "sa-launcher:";';
    const set = embedLauncherSum(code, digest);
    expect(set).toBe(`a = parseLauncherSum("sa-launcher:${digest}"); m = "sa-launcher:";`);
    expect(embedLauncherSum(set, "b".repeat(64))).toContain(`"sa-launcher:${"b".repeat(64)}"`);
    expect(() => embedLauncherSum("no literal", digest)).toThrow(/found 0/);
    expect(() => embedLauncherSum('"sa-launcher:none" "sa-launcher:none"', digest)).toThrow(/found 2/);
  });
});
