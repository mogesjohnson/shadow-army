import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitAtLeast, parseGitVersion, readGitVersionOutput, requireGit, requireHarnessGit, type VersionExec } from "./version.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const folder = (name: string) => { const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sa-ver-"))); roots.push(root); const dir = join(root, name); mkdirSync(dir); return dir; };
const gitName = process.platform === "win32" ? "git.exe" : "git";
const timeout = () => Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" });

describe("git minimum", () => {
  it("parses Windows, Apple and plain output", () => {
    expect(parseGitVersion("git version 2.47.1.windows.1\n")).toEqual([2, 47, 1]);
    expect(parseGitVersion("git version 2.39.5 (Apple Git-154)")).toEqual([2, 39, 5]);
    expect(parseGitVersion("git version 2.43.0")).toEqual([2, 43, 0]);
    expect(parseGitVersion("git version 2.41")).toEqual([2, 41, 0]);
    expect(parseGitVersion("not git")).toBeUndefined();
  });

  it("compares against the minimum", () => {
    expect(gitAtLeast([2, 41, 0], "2.41")).toBe(true);
    expect(gitAtLeast([2, 40, 9], "2.41")).toBe(false);
    expect(gitAtLeast([3, 0, 0], "2.41")).toBe(true);
    expect(gitAtLeast([1, 99, 0], "2.41")).toBe(false);
  });

  it("passes a new git and fails an old one naming both versions", async () => {
    await expect(requireGit("2.41", async () => "git version 2.47.1.windows.1")).resolves.toBeUndefined();
    await expect(requireGit("2.41", async () => "git version 2.39.5 (Apple Git-154)")).rejects.toThrow(/2\.41 or newer.*found 2\.39\.5/);
  });

  it("fails closed on unreadable output or a git that won't run", async () => {
    await expect(requireGit("2.41", async () => "hello")).rejects.toThrow(/can't be read; it printed: hello/);
    await expect(requireGit("2.41", async () => { throw new Error("ENOENT"); })).rejects.toThrow(/can't be run: ENOENT/);
  });

  it("never runs a git inside the working tree, and fails closed with none outside (review 248 C1)", async () => {
    const work = folder("work");
    const marker = join(work, "ran");
    writeFileSync(join(work, gitName), ["#!/bin/sh", `echo x > "${marker.split(sep).join("/")}"`, "echo git version 9.9.9", ""].join("\n"), { mode: 0o755 });
    const ran: string[] = [];
    const exec: VersionExec = async (file) => { ran.push(file); return "git version 2.47.1"; };
    await expect(requireHarnessGit("2.41", work, [work, ".", ""].join(delimiter), exec)).rejects.toThrow(/can't be run: git was not found in any fully qualified PATH entry outside the repository/);
    expect(ran).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("checks the exact git resolveGit picks, by absolute path (review 248 C1)", async () => {
    const work = folder("work");
    const outside = folder("bin");
    writeFileSync(join(work, gitName), "");
    writeFileSync(join(outside, gitName), "");
    const ran: string[][] = [];
    const exec: VersionExec = async (file, args) => { ran.push([file, ...args]); return "git version 2.39.5"; };
    await expect(requireHarnessGit("2.41", work, [work, "git", outside].join(delimiter), exec)).rejects.toThrow(/found 2\.39\.5/);
    expect(ran).toEqual([[join(outside, gitName), "--version"]]);
  });

  it("tries a timed-out git once more, and no more (review 248 C2)", async () => {
    const calls: number[] = [];
    const slowOnce: VersionExec = async (_file, _args, options) => { calls.push(options.timeout); if (calls.length === 1) throw timeout(); return "git version 2.47.1"; };
    await expect(readGitVersionOutput("/x/git", slowOnce, 1000, 2)).resolves.toBe("git version 2.47.1");
    expect(calls).toEqual([1000, 1000]);
    let tries = 0;
    const never: VersionExec = async () => { tries++; throw timeout(); };
    await expect(readGitVersionOutput("/x/git", never, 1000, 2)).rejects.toThrow(/took longer than 1 s, 2 times/);
    expect(tries).toBe(2);
  });

  it("does not retry a git that can't run", async () => {
    let tries = 0;
    const missing: VersionExec = async () => { tries++; throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }); };
    await expect(readGitVersionOutput("/x/git", missing, 1000, 2)).rejects.toThrow(/ENOENT/);
    expect(tries).toBe(1);
  });
});
