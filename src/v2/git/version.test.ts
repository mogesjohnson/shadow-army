import { describe, expect, it } from "vitest";
import { gitAtLeast, parseGitVersion, requireGit } from "./version.js";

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
});
