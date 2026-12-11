import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { armyMark, type GitFactory } from "./snapshot.js";
import { HarnessGit } from "./git/harness.js";
import { HarnessHold } from "./git/hold.js";
import { canonicalPath, git } from "../workspace/git.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { findRepo, PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, factory, roster, until } from "./fixture-main.testutil.js";
import { offices, repos, setup, snapshots, useOfficeHooks } from "./postOffice.testutil.js";

// A pass-through wrapper, so one test can fail the removal of Claude's instruction folder at a stop (#111 C19).
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rm: vi.fn(real.rm) };
});
useOfficeHooks();


describe("M1b-26 harness git and outside snapshots", () => {
  it("prepares an office without starting the hold, and runs its one recovery before the first channel opens (PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const state = join(repo.dir, ".shadow", "v2", "git-hold.json");
    let starts = 0;
    const office = await PostOffice.prepare({ cwd: repo.dir, credential, roster, channelFactory: (options) => { starts++; return factory(options); } }); offices.push(office);
    expect(existsSync(state)).toBe(false);
    const first = office.recover();
    expect(office.recover()).toBe(first);
    await office.open("scout");
    expect(existsSync(state)).toBe(true);
    expect(starts).toBe(1);
  }, 30_000);

  it("unregisters at its recovery a worktree the owner removed outside sa, so its hold doesn't outlive it (review 184 C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const state = join(repo.dir, ".shadow", "v2", "git-hold.json"), gitDir = join(repo.dir, ".git");
    const hooksDir = mkdtempSync(join(tmpdir(), "sa-hooks-")), tree = join(mkdtempSync(join(tmpdir(), "sa-gone-")), "snap");
    // An earlier post office registered a worktree, and the owner then deleted its folder.
    const earlier = new HarnessHold({ repo: { gitDir, workTree: repo.dir, commonDir: gitDir }, gitFor: (where) => new HarnessGit({ repo: where, hooksDir }), statePath: state, log: () => {} });
    await earlier.start();
    await git(repo.dir, ["worktree", "add", "-q", "--detach", tree]);
    await earlier.register({ gitDir: join(gitDir, "worktrees", "snap"), workTree: tree, commonDir: gitDir });
    rmSync(tree, { recursive: true, force: true });
    const events: OfficeEvent[] = [];
    const office = await PostOffice.prepare({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event), channelFactory: factory }); offices.push(office);
    await office.recover();
    const hold = events.filter((event) => event.type === "git_hold").map((event) => event.data as { event?: string; held?: boolean; reason?: string });
    const forgot = hold.findIndex((event) => event.event === "trusted" && /snap removed outside Shadow Army/.test(event.reason ?? ""));
    expect(forgot).toBeGreaterThan(-1);
    // The start held on the gone folder; after the recovery unregistered it, the recheck released the hold.
    expect(hold.slice(0, forgot)).toContainEqual(expect.objectContaining({ event: "held" }));
    expect(hold.slice(forgot)).toContainEqual(expect.objectContaining({ event: "released" }));
    expect(hold.slice(forgot).some((event) => event.event === "held" || event.held)).toBe(false);
    expect((JSON.parse(readFileSync(state, "utf8")) as { repos: unknown[] }).repos).toHaveLength(1);
    await office.open("scout");
  }, 60_000);

  it("opens a read-only session in a snapshot outside the folder, under the army's mark, and removes it at close", async () => {
    const { repo, office, events } = await setup();
    const opened = await office.open("scout");
    const subfolder = join(snapshots, `${office.root.split("/").at(-1)}-${armyMark(office.root)}`);
    expect(opened.cwd).toBe(join(subfolder, opened.session));
    expect(opened.cwd.startsWith(repo.dir)).toBe(false);
    expect(readdirSync(opened.cwd)).toContain("README.md");
    await office.closeSession("scout");
    expect(existsSync(opened.cwd)).toBe(false);
    expect(existsSync(subfolder)).toBe(false);
    expect(events.find((event) => event.type === "session_closed")?.data).toMatchObject({ retained: false });
  }, 30_000);

  it("starts no soldier when SHADOW_ARMY_SNAPSHOTS is bad, and never runs it in the folder", async () => {
    process.env.SHADOW_ARMY_SNAPSHOTS = "relative/path";
    try {
      const { office } = await setup();
      await expect(office.open("scout")).rejects.toThrow("SHADOW_ARMY_SNAPSHOTS must be an absolute path");
    } finally { process.env.SHADOW_ARMY_SNAPSHOTS = snapshots; }
  });

  it("keeps a read-only turn's harness git calls, hold checks included, to a fixed count (each costs ~440 ms on Windows)", async () => {
    const repo = makeRepo(); repos.push(repo);
    for (const name of ["a", "b", "c"]) repo.write(`src/${name}.ts`, "owner's uncommitted work\n");
    const calls: string[][] = [];
    const counting: GitFactory = (target) => {
      const harness = new HarnessGit({ repo: target, hooksDir: join(repo.dir, ".shadow", "v2", "hooks") });
      return { run: (args, kind, cwd) => { calls.push(args); return harness.run(args, kind, cwd); } };
    };
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, gitFactory: counting,
      channelFactory: (): NativeChannel => ({ async send() { return { status: "completed", text: "ok", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} }) });
    offices.push(office);
    await office.open("scout");
    calls.length = 0;
    expect((await office.send("scout", "look")).status).toBe("completed");
    console.log(`read-only turn: ${calls.length} harness git calls: ${calls.map((args) => args[0]).join(" ")}`);
    // Three dirty files are hashed in one call per guard read, not one call each.
    expect(calls.filter((args) => args[0] === "hash-object")).toHaveLength(2);
    // Was 34 (one hash-object per dirty file per read, and a hold check twice in a row after the turn).
    // 28 before #120's repaired audit (review 15 C9), which adds a config, a diff and an ls-files call per turn.
    expect(calls.length).toBeLessThanOrEqual(31);
  }, 60_000);

  it("puts no ignore file back through a link out of the snapshot on a live turn, and reports it (review 15 C9)", async () => {
    const repo = makeRepo({ "README.md": "hello\n", ".gitignore": "*.tmp\n", "sub/.gitignore": "*.log\n" }); repos.push(repo);
    const outside = mkdtempSync(join(homedir(), ".sa-test-outside-"));
    const events: OfficeEvent[] = [];
    try {
      await mkdir(join(outside, "sub")); await writeFile(join(outside, "sub", ".gitignore"), "outside\n"); await writeFile(join(outside, "hard"), "outside\n"); await writeFile(join(outside, "sub", "keep"), "keep\n");
      const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
        channelFactory: (options): NativeChannel => ({ async send() {
          rmSync(join(options.cwd, "sub"), { recursive: true }); symlinkSync(join(outside, "sub"), join(options.cwd, "sub"), process.platform === "win32" ? "junction" : "dir");
          rmSync(join(options.cwd, ".gitignore")); linkSync(join(outside, "hard"), join(options.cwd, ".gitignore"));
          return { status: "completed", text: "ok", refusal: false };
        }, async interrupt() {}, async respondApproval() {}, async close() {} }) });
      offices.push(office);
      const opened = await office.open("scout");
      await office.send("scout", "look");
      expect(events.find((event) => event.type === "read_violation")?.data).toMatchObject({ files: expect.arrayContaining([".gitignore", "sub/.gitignore"]) });
      expect([await readFile(join(outside, "sub", ".gitignore"), "utf8"), await readFile(join(outside, "hard"), "utf8")]).toEqual(["outside\n", "outside\n"]);
      // Putting the snapshot back unlinks the link first: git's clean would otherwise delete the outside folder's files.
      expect(existsSync(join(outside, "sub", "keep"))).toBe(true);
      expect(await readFile(join(opened.cwd, "sub", ".gitignore"), "utf8")).toBe("*.log\n");
    } finally { rmSync(outside, { recursive: true, force: true }); }
  }, 60_000);

  it("refuses a folder outside any git working tree", async () => {
    const outside = mkdtempSync(join(homedir(), ".sa-test-nogit-"));
    try { await expect(PostOffice.create({ cwd: outside, credential, roster })).rejects.toThrow("the army runs only inside a git working tree"); }
    finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("finds the repository through a junction, as git does, and still refuses one into a folder git rejects", () => {
    const repo = makeRepo(); repos.push(repo);
    const outside = mkdtempSync(join(homedir(), ".sa-test-nogit-"));
    const alias = join(tmpdir(), `sa-test-alias-${process.pid}-${Date.now()}`), stray = `${alias}-nogit`;
    symlinkSync(join(repo.dir, "src"), alias, "junction");
    symlinkSync(outside, stray, "junction");
    try {
      // The folder git names from the junction, not the junction's own parents (the mod relay starts in such a folder).
      expect(canonicalPath(findRepo(alias).workTree)).toBe(canonicalPath(repo.git("rev-parse", "--show-toplevel")));
      expect(() => findRepo(stray)).toThrow("the army runs only inside a git working tree");
    } finally { unlinkSync(alias); unlinkSync(stray); rmSync(outside, { recursive: true, force: true }); }
  });
});


describe("M1b-26 review 11: write sessions on harness git, and reconnect cleanup", () => {
  const builders = makeRoster({ tank: { cli: "claude", model: "synthetic", roles: ["build"], write: true }, scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false } });
  /** Harness git that records each call's repository and arguments, and can fail `worktree remove` or `worktree add`. */
  function spyGit(dir: string, calls: string[][], failRemove: { on: boolean; add?: boolean }): GitFactory {
    return (repo) => {
      const harness = new HarnessGit({ repo, hooksDir: join(dir, ".shadow", "v2", "hooks") });
      return { run: async (args, kind, cwd) => {
        calls.push([resolve(repo.workTree), ...args]);
        if (failRemove.on && args[0] === "worktree" && args[1] === "remove") return { code: 1, stdout: "", stderr: "locked" };
        if (failRemove.add && args[0] === "worktree" && args[1] === "add") return { code: 1, stdout: "", stderr: "add failed" };
        return harness.run(args, kind, cwd);
      } };
    };
  }
  async function office(failRemove = { on: false }) {
    const repo = makeRepo(); repos.push(repo);
    const calls: string[][] = [];
    const channels: ChannelOptions[] = [];
    const events: OfficeEvent[] = [];
    const created = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, gitFactory: spyGit(repo.dir, calls, failRemove), onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => {
      channels.push(options);
      return { async send() { await writeFile(join(options.cwd, "src", "a.ts"), "claimed\n").catch(() => {}); return { status: "completed", text: "done", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(created);
    return { repo, office: created, calls, channels, events };
  }

  it("opens no write worktree while harness git is held, then makes, audits and commits it through harness git", async () => {
    const { repo, office: post, calls } = await office();
    const hook = join(repo.dir, ".git", "hooks", "post-checkout");
    await writeFile(hook, "#!/bin/sh\n");
    await expect(post.open("tank", { claims: ["src/a.ts"] })).rejects.toThrow(/harness git held/);
    expect(existsSync(join(repo.dir, ".shadow", "worktrees"))).toBe(false);
    rmSync(hook);
    const result = await post.send("tank", "edit", { claims: ["src/a.ts"] });
    expect(result.write?.applicable).toBe(true);
    expect(calls.some((call) => call[1] === "worktree" && call[2] === "add")).toBe(true);
    const inWorktree = calls.filter((call) => call[0] === resolve(result.write!.worktree)).map((call) => call.slice(1).find((arg) => !arg.startsWith("-") && !arg.includes("=")));
    expect(inWorktree).toEqual(expect.arrayContaining(["diff", "ls-files", "add", "commit"]));
  }, 60_000);

  it("removes the worktree when the hold fires on the check after `worktree add`, and releases the claims (C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const hook = join(repo.dir, ".git", "hooks", "post-checkout");
    const inner = spyGit(repo.dir, [], { on: false });
    let fire = true;
    const gitFactory: GitFactory = (target) => {
      const git = inner(target);
      return { run: async (args, kind, cwd) => {
        const result = await git.run(args, kind, cwd);
        if (fire && args[0] === "worktree" && args[1] === "add") { fire = false; await writeFile(hook, "#!/bin/sh\n"); }
        return result;
      } };
    };
    const post = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, gitFactory, channelFactory: (): NativeChannel => ({
      async send() { return { status: "completed", text: "done", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} }) });
    offices.push(post);
    await expect(post.open("tank", { claims: ["src/a.ts"] })).rejects.toThrow(/harness git held/);
    const folder = join(repo.dir, ".shadow", "worktrees");
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
    expect(existsSync(join(repo.dir, ".git", "worktrees")) ? readdirSync(join(repo.dir, ".git", "worktrees")) : []).toEqual([]);
    rmSync(hook);
    const result = await post.send("tank", "edit", { claims: ["src/a.ts"] });
    expect(result.status).toBe("completed");
  }, 60_000);

  it("holds harness git when the soldier changes its worktree's metadata during the turn, as the worktree was trusted before it started (w311 P1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const post = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => ({
      async send() {
        const gitDir = readFileSync(join(options.cwd, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
        await mkdir(join(gitDir, "info"), { recursive: true });
        await writeFile(join(gitDir, "info", "attributes"), "*.ts filter=evil\n");
        return { status: "completed", text: "done", refusal: false };
      }, async interrupt() {}, async respondApproval() {}, async close() {} }) });
    offices.push(post);
    await post.open("tank", { claims: ["src/a.ts"] });
    const result = await post.send("tank", "edit", { claims: ["src/a.ts"] }).catch((error: unknown) => ({ error: String(error) }));
    const text = JSON.stringify(result) + JSON.stringify(events);
    expect(text).toMatch(/held/);
  }, 60_000);

  it("keeps a down session and its snapshot when reconnecting can't remove it, and the next reconnect does", async () => {
    const failRemove = { on: true };
    const { office: post, channels, events } = await office(failRemove);
    const first = await post.open("scout");
    channels[0]!.onEvent({ type: "error", data: { kind: "login_needed" } });
    channels[0]!.onEvent({ type: "closed", data: {} });
    await until(() => events.some((event) => event.type === "down"));
    await expect(post.open("scout")).rejects.toThrow("could not be removed");
    expect(existsSync(first.cwd)).toBe(true);
    failRemove.on = false;
    const second = await post.open("scout");
    expect(second.cwd).not.toBe(first.cwd);
    expect(existsSync(first.cwd)).toBe(false);
  }, 60_000);

  it("lets reconnect start fresh after a restart removed the old snapshot but could not open a new one (review 15 C8)", async () => {
    const failRemove = { on: false, add: false };
    const { office: post, channels, events } = await office(failRemove);
    const first = await post.open("scout");
    failRemove.add = true;
    channels[0]!.onEvent({ type: "closed", data: {} });
    await until(() => events.some((event) => event.type === "down"));
    expect(existsSync(first.cwd)).toBe(false);
    failRemove.add = false;
    const second = await post.open("scout");
    expect(second.cwd).not.toBe(first.cwd);
    expect(existsSync(second.cwd)).toBe(true);
  }, 60_000);

  it("reports the applied edits and the hold when the hold fires after an apply while another turn runs (w168 note)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const hook = join(repo.dir, ".git", "hooks", "post-checkout");
    const inner = spyGit(repo.dir, [], { on: false });
    const gitFactory: GitFactory = (target) => {
      const git = inner(target);
      return { run: async (args, kind, cwd) => {
        const result = await git.run(args, kind, cwd);
        if (args[0] === "apply" && !args.includes("--check") && !args.includes("-R")) await writeFile(hook, "#!/bin/sh\n");
        return result;
      } };
    };
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const post = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, gitFactory, channelFactory: (options): NativeChannel => ({
      async send() {
        if (options.cwd.includes("worktrees")) await writeFile(join(options.cwd, "src", "a.ts"), "claimed\n");
        else await gate;
        return { status: "completed", text: "done", refusal: false };
      }, async interrupt() {}, async respondApproval() {}, async close() {} }) });
    offices.push(post);
    const scout = post.send("scout", "look");
    await until(() => (post as unknown as { sessions: Map<string, { guardBase?: unknown }> }).sessions.get("scout")?.guardBase !== undefined);
    const result = await post.send("tank", "edit", { claims: ["src/a.ts"] }).finally(release);
    expect(result.write?.apply).toMatchObject({ applied: true, files: [expect.objectContaining({ path: "src/a.ts" })] });
    // #92 C6: a hold after the apply is reported beside the applied outcome, never in place of it.
    expect(result.logFailure).toMatch(/harness git held.*post-checkout/);
    rmSync(hook);
    expect((await scout).status).toBe("failed");
  }, 60_000);
});
