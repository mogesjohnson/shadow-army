import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { WriteOutcome } from "./channel.js";
import { applyAudited } from "./apply.js";
import { HarnessGit } from "./git/harness.js";
import { findRepo } from "./postOffice.js";

vi.setConfig({ testTimeout: 60_000 });

// The patch folders the mocked removal refused; teardown removes them with the real rmSync.
const patchDirs = vi.hoisted(() => [] as string[]);
const attempts = vi.hoisted(() => [] as string[]);
const refusal = vi.hoisted(() => ({ on: true }));

// #94 C14: removing the temporary patch folder fails, as when antivirus or another process holds it open on Windows.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, rm: async (path: string, options?: Parameters<typeof real.rm>[1]) => {
    if (!/sa-apply-(?!hooks-|wt-)/.test(String(path))) return real.rm(path, options);
    attempts.push(path);
    if (!refusal.on) return real.rm(path, options);
    patchDirs.push(path);
    throw new Error("EBUSY: resource busy or locked");
  } };
});

const repos: ReturnType<typeof makeRepo>[] = [];
afterEach(() => {
  refusal.on = true;
  attempts.length = 0;
  repos.splice(0).forEach((repo) => repo.cleanup());
  while (patchDirs.length) rmSync(patchDirs.pop()!, { recursive: true, force: true });
});

/** A repository whose audited commit edits src/a.ts, and the harness git of its folder. */
async function audited() {
  const repo = makeRepo(); repos.push(repo);
  const base = repo.git("rev-parse", "HEAD"), wt = mkdtempSync(join(tmpdir(), "sa-apply-wt-"));
  repo.git("worktree", "add", "-q", "-b", "shadow/tank/t1", wt, base);
  await writeFile(join(wt, "src/a.ts"), "audited\n");
  repo.git("-C", wt, "commit", "-qam", "audited");
  const tip = repo.git("-C", wt, "rev-parse", "HEAD");
  const harness = new HarnessGit({ repo: findRepo(repo.dir), hooksDir: mkdtempSync(join(tmpdir(), "sa-apply-hooks-")) });
  const run = (args: string[], kind?: Parameters<HarnessGit["run"]>[1]) => harness.run(args, kind);
  return { repo, run, write: { applicable: true, base, start: base, tip, branch: "shadow/tank/t1" } as WriteOutcome, wt };
}

describe("#94 C14: when the temporary patch folder cannot be removed", () => {
  it("still returns the applied files, with the cleanup failure as a separate warning naming the folder", async () => {
    const { repo, run, write, wt } = await audited();
    const result = await applyAudited(run, write);
    expect(result).toMatchObject({ applied: true, files: [{ change: "M", path: "src/a.ts" }] });
    expect(result.cleanup).toContain("EBUSY");
    expect(patchDirs).toHaveLength(1);
    expect(result.cleanup).toContain(patchDirs[0]!);
    expect(await readFile(join(repo.dir, "src/a.ts"), "utf8")).toBe("audited\n");
    repo.git("worktree", "remove", "--force", wt);
  });

  it("keeps a refusal's reason and clashes too, so nothing reads as applied", async () => {
    const { repo, run, write, wt } = await audited();
    repo.write("src/a.ts", "owner's own edit\n");
    const result = await applyAudited(run, write);
    expect(result).toMatchObject({ applied: false, clashes: ["src/a.ts"] });
    expect(result.cleanup).toContain("EBUSY");
    repo.git("worktree", "remove", "--force", wt);
  });

  it("names no cleanup when the folder was removed", async () => {
    const { repo, run, write, wt } = await audited();
    refusal.on = false;
    const result = await applyAudited(run, write);
    expect(result).toEqual({ applied: true, files: [{ change: "M", path: "src/a.ts" }] });
    repo.git("worktree", "remove", "--force", wt);
  });

  it("lets a non-git error propagate, after a best-effort removal that fails too", async () => {
    const { repo, write, wt } = await audited();
    const broken = new Error("the harness broke");
    await expect(applyAudited(async () => { throw broken; }, write)).rejects.toBe(broken);
    expect(attempts).toHaveLength(1);
    repo.git("worktree", "remove", "--force", wt);
  });

  it("removes the folder it made when nothing refuses", async () => {
    const { repo, run, write, wt } = await audited();
    refusal.on = false;
    await applyAudited(run, write);
    expect(attempts).toHaveLength(1);
    expect(existsSync(attempts[0]!)).toBe(false);
    repo.git("worktree", "remove", "--force", wt);
  });
});
