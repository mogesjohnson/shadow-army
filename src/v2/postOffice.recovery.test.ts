import { type TreeListing } from "./contain/windows.js";
import type { Identity } from "./contain/trees.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type GitFactory } from "./snapshot.js";
import { HarnessGit } from "./git/harness.js";
import { git } from "../workspace/git.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import type { EndResult, SweepOps } from "./contain/sweep.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, roster, until } from "./fixture-main.testutil.js";
import { offices, repos, snapshots, useOfficeHooks } from "./postOffice.testutil.js";

// A pass-through wrapper, so one test can fail the removal of Claude's instruction folder at a stop (#111 C19).
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rm: vi.fn(real.rm) };
});
useOfficeHooks();


describe("M1b-26 PO-1 recovery of earlier offices' trees, turns and snapshots (fake processes, no real waits)", () => {
  /** pid -> start time of the processes that run (this office's own, 1, unless named); an end removes one unless `end` says otherwise. */
  function fakeOps(alive: Map<number, number>, ended: number[] = [], end: { result: EndResult } = { result: "ended" }): SweepOps {
    let clock = 0;
    return { platform: "linux", trust: null, probe: async (pid) => alive.get(pid) ?? (pid === process.pid ? 1 : "absent"), commandOf: async (pid) => `fake ${pid}`,
      endIdentity: async (target) => { if (end.result !== "ended") return end.result; ended.push(target.pid); alive.delete(target.pid); return "ended"; },
      wait: async (ms) => { clock += ms; }, now: () => clock };
  }
  const idle = (options: ChannelOptions): NativeChannel => ({ async send(text) { return { status: "completed", text, refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {}, ...{ options } });
  const v2 = (dir: string, ...path: string[]) => join(dir, ".shadow", "v2", ...path);
  const office = (pid: number, startTime: number) => `${JSON.stringify({ kind: "post-office", pid, startTime })}\n`;
  const base = { head: "", branch: "", dirty: [], index: [], refs: [] };
  const completions = async (dir: string) => (await readFile(v2(dir, "completed-turns.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { turn: string });
  async function earlier(dir: string, files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(v2(dir, path)), { recursive: true }); await writeFile(v2(dir, path), text); }
  }
  const start = (dir: string, ops: SweepOps, events: OfficeEvent[] = []) => PostOffice.create({ cwd: dir, credential, roster, processOps: ops, onEvent: (event) => events.push(event), channelFactory: idle })
    .then((made) => { offices.push(made); return made; });

  it("ends a dead office's tree, closes its turn's guard late, and leaves turns whose office runs or can't be identified (PO-1, PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const turn = (id: string) => JSON.stringify({ turn: `t-${id}`, soldier: "scout", time: new Date().toISOString(), base });
    await earlier(repo.dir, { "trees/s-dead.jsonl": `${office(999, 5)}${JSON.stringify({ kind: "process", pid: 501, startTime: 3 })}\n`, "trees/s-live.jsonl": office(700, 7),
      "turns/s-dead.json": turn("dead"), "turns/s-live.json": turn("live"), "turns/s-none.json": turn("none"), "turns/s-broken.json": "{" });
    await writeFile(v2(repo.dir, "trees", "s-broken.jsonl"), office(998, 4));
    const events: OfficeEvent[] = [], ended: number[] = [];
    await start(repo.dir, fakeOps(new Map([[501, 3], [700, 7]]), ended), events);
    expect(ended).toEqual([501]);
    expect(readdirSync(v2(repo.dir, "trees")).sort()).toEqual(["s-live.jsonl"]);
    const lines = events.filter((event) => event.type === "late_guard").map((event) => (event.data as { line: string }).line);
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/^s-broken's turn at an unknown time not checked: baseline missing$/), expect.stringMatching(/turn at \d\d:\d\d checked after its post office stopped: /)]));
    expect(lines).toHaveLength(2);
    expect(readdirSync(v2(repo.dir, "turns")).sort()).toEqual(["s-live.json", "s-none.json"]);
    expect(events.find((event) => event.type === "startup" && (event.data as { unresolved?: boolean }).unresolved)?.data).toMatchObject({ session: "s-none" });
    expect((await completions(repo.dir)).map((line) => line.turn).sort()).toEqual(["s-broken:unreadable", "t-dead"]);
  });

  it("removes a baseline whose completion is on disk without reporting it again, and keeps one whose completion can't be written (PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    for (const [session, turn] of [["s-done", "t-done"], ["s-open", "t-open"]]) {
      await earlier(repo.dir, { [`turns/${session}.json`]: JSON.stringify({ turn, soldier: "scout", time: new Date().toISOString(), base }), [`trees/${session}.jsonl`]: office(998, 4) });
    }
    // s-done finished, but its office stopped before the baseline went; the completion file can't be appended to.
    await mkdir(v2(repo.dir, "completed-turns.jsonl"));
    const events: OfficeEvent[] = [];
    const first = await start(repo.dir, fakeOps(new Map()), events);
    expect(readdirSync(v2(repo.dir, "turns")).sort()).toEqual(["s-done.json", "s-open.json"]);
    expect(events.some((event) => event.type === "startup" && (event.data as { pending?: boolean }).pending)).toBe(true);
    rmSync(v2(repo.dir, "completed-turns.jsonl"), { recursive: true });
    await writeFile(v2(repo.dir, "completed-turns.jsonl"), `${JSON.stringify({ turn: "t-done" })}\n`);
    events.length = 0;
    await first.open("scout");
    expect(readdirSync(v2(repo.dir, "turns"))).toEqual([]);
    expect(events.filter((event) => event.type === "late_guard").map((event) => (event.data as { session: string }).session)).toEqual(["s-open"]);
    expect((await completions(repo.dir)).map((line) => line.turn)).toEqual(["t-done", "t-open"]);
  });

  it("starts no soldier while an earlier tree's process can't be ended, and starts once it can (C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    await earlier(repo.dir, { "trees/s-dead.jsonl": `${office(999, 5)}${JSON.stringify({ kind: "process", pid: 501, startTime: 3 })}\n` });
    const end = { result: "declined" as EndResult }, alive = new Map([[501, 3]]);
    const first = await start(repo.dir, fakeOps(alive, [], end));
    await expect(first.open("scout")).rejects.toThrow(/earlier trees still run, and no soldier starts until they stop: 501 fake 501/);
    expect(readdirSync(v2(repo.dir, "trees"))).toEqual(["s-dead.jsonl"]);
    end.result = "ended";
    await first.open("scout");
    expect(alive.size).toBe(0);
  });

  /** A read-only snapshot a stopped office left: a real worktree under the snapshot root, its record and a dead office's tree. */
  async function leftSnapshot(repo: ReturnType<typeof makeRepo>, id: string) {
    const path = join(snapshots, `left-${Date.now()}`, id);
    await mkdir(dirname(path), { recursive: true });
    await git(repo.dir, ["worktree", "add", "--detach", path]);
    const gitDir = (await git(path, ["rev-parse", "--absolute-git-dir"])).trim();
    const head = (await git(path, ["rev-parse", "HEAD"])).trim();
    await earlier(repo.dir, { [`snapshots/${id}.json`]: JSON.stringify({ path, root: snapshots, gitDir, head }), [`trees/${id}.jsonl`]: office(999, 5) });
    return { path, gitDir, record: v2(repo.dir, "snapshots", `${id}.json`) };
  }

  it("reports a write in a snapshot a dead office left, then removes it and its record (WSP-11)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const left = await leftSnapshot(repo, "s-snap");
    await writeFile(join(left.path, "soldier.txt"), "a write\n");
    const events: OfficeEvent[] = [];
    const made = await start(repo.dir, fakeOps(new Map()), events);
    expect(events.find((event) => event.type === "read_violation")?.data).toMatchObject({ session: "s-snap", files: ["soldier.txt"] });
    expect([existsSync(left.path), existsSync(left.record)]).toEqual([false, false]);
    await made.close();
  }, 60_000);

  it("reports an orphan snapshot whose folder is gone and removes only its own worktree entry (WSP-11)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const left = await leftSnapshot(repo, "s-orphan");
    rmSync(left.path, { recursive: true, force: true });
    const events: OfficeEvent[] = [];
    await start(repo.dir, fakeOps(new Map()), events);
    expect(events.find((event) => event.type === "snapshot" && (event.data as { orphan?: boolean }).orphan)?.data).toMatchObject({ session: "s-orphan", line: expect.stringMatching(/was gone; its worktree entry is removed/) });
    expect([existsSync(left.gitDir), existsSync(left.record)]).toEqual([false, false]);
  }, 60_000);

  it("removes a snapshot killed after `worktree add` but before its git folder was recorded, entry included (review 198 C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const left = await leftSnapshot(repo, "s-unrecorded");
    await writeFile(left.record, JSON.stringify({ path: left.path, root: snapshots }));
    await start(repo.dir, fakeOps(new Map()));
    expect([existsSync(left.path), existsSync(left.gitDir), existsSync(left.record)]).toEqual([false, false, false]);
  }, 60_000);

  it("records git's refusal to remove an unrecorded snapshot's worktree entry (build note 208 C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const left = await leftSnapshot(repo, "s-refused");
    await writeFile(left.record, JSON.stringify({ path: left.path, root: snapshots }));
    const events: OfficeEvent[] = [];
    const gitFactory: GitFactory = (found) => {
      const harness = new HarnessGit({ repo: found, hooksDir: join(repo.dir, ".shadow", "v2", "hooks") });
      return { run: async (args, kind, cwd) => (args[0] === "worktree" && args[1] === "remove" ? { code: 128, stdout: "", stderr: "fatal: cannot remove: locked" } : harness.run(args, kind, cwd)) };
    };
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), gitFactory, onEvent: (event) => events.push(event), channelFactory: idle }); offices.push(made);
    expect(events.find((event) => event.type === "snapshot" && (event.data as { worktreeRemove?: unknown }).worktreeRemove)?.data).toMatchObject({ session: "s-refused", worktreeRemove: { code: 128, stderr: expect.stringMatching(/locked/) } });
    expect(existsSync(left.record)).toBe(false); // the record is cleared as before; the entry stays
  }, 60_000);

  it("keeps a dead office's turn and snapshot while harness git is held, and recovers both once a hold check passes (WSP-10)", async () => {
    const repo = makeRepo(); repos.push(repo);
    // A hook added while the first office runs holds it, and an office that ended held stays held at the next start.
    const first = await start(repo.dir, fakeOps(new Map()));
    const hook = join(repo.dir, ".git", "hooks", "post-checkout");
    await writeFile(hook, "#!/bin/sh\n");
    await expect(first.open("scout")).rejects.toThrow(/harness git held/);
    await first.close();
    const left = await leftSnapshot(repo, "s-held");
    await earlier(repo.dir, { "turns/s-held.json": JSON.stringify({ turn: "t-held", soldier: "scout", time: new Date().toISOString(), base }) });
    const events: OfficeEvent[] = [];
    const second = await start(repo.dir, fakeOps(new Map()), events);
    expect(events.some((event) => event.type === "startup" && (event.data as { pending?: boolean }).pending)).toBe(true);
    await expect(second.open("scout")).rejects.toThrow(/harness git held/);
    expect([existsSync(v2(repo.dir, "turns", "s-held.json")), existsSync(left.path), existsSync(left.record)]).toEqual([true, true, true]);
    rmSync(hook);
    await second.open("scout");
    expect([existsSync(v2(repo.dir, "turns", "s-held.json")), existsSync(left.path), existsSync(left.record)]).toEqual([false, false, false]);
    expect(events.some((event) => event.type === "late_guard" && /checked after its post office stopped/.test((event.data as { line: string }).line))).toBe(true);
    await second.close();
  }, 60_000);

  it("keeps each turn's baseline on disk while it runs, records the finished turn by its ID, and sends nothing when the baseline can't be written (PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const seen: boolean[] = [];
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), channelFactory: (options) => ({ ...idle(options),
      async send(text) { seen.push(readdirSync(v2(repo.dir, "turns")).length === 1); return { status: "completed", text, refusal: false }; } }) }); offices.push(made);
    await made.send("scout", "first");
    expect(seen).toEqual([true]);
    expect(readdirSync(v2(repo.dir, "turns"))).toEqual([]);
    const [first] = await completions(repo.dir);
    expect(first!.turn).toMatch(/^[0-9a-f-]{36}$/);
    rmSync(v2(repo.dir, "turns"), { recursive: true });
    await writeFile(v2(repo.dir, "turns"), "a file where the folder goes");
    const blocked = await made.send("scout", "second");
    expect(seen).toEqual([true]);
    expect(blocked.status).not.toBe("completed");
    expect(blocked.error?.message).toMatch(/baseline could not be written/);
  });

  it("keeps the turn's baseline pending, with no completion, when the guard comparison can't run (C6, PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), channelFactory: (options) => ({ ...idle(options),
      async send(text) {
        // The checkout's index is unreadable afterwards, so the end-of-turn state can't be read.
        await writeFile(join(repo.dir, ".git", "index"), "not an index");
        return { status: "completed", text, refusal: false };
      } }) }); offices.push(made);
    const result = await made.send("scout", "break");
    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/checkout guard could not complete/);
    expect(readdirSync(v2(repo.dir, "turns"))).toHaveLength(1);
    expect(existsSync(v2(repo.dir, "completed-turns.jsonl"))).toBe(false);
  });

  const treeFiles = (dir: string) => existsSync(v2(dir, "trees")) ? readdirSync(v2(dir, "trees")) : [];
  const treeLines = async (dir: string, id: string) => (await readFile(v2(dir, "trees", `${id}.jsonl`), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as object);

  it("writes the tree record before the CLI starts, adds the guardian and each turn's listing, and removes it at close (PO-11, PO-16)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const listings: TreeListing[] = [{ status: "listed", processes: [{ pid: 601, startTime: 7 }] }, { status: "incomplete", reason: "query timed out", lastVerified: [{ pid: 602, startTime: 8 }] }];
    let atStart: string[] = [];
    const events: OfficeEvent[] = [];
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), onEvent: (event) => events.push(event), channelFactory: (options) => {
      atStart = treeFiles(repo.dir);
      return { ...idle(options), guardian: { pid: 600, startTime: 6 }, list: async () => listings.shift() ?? { status: "listed", processes: [] } };
    } }); offices.push(made);
    const opened = await made.open("scout");
    expect(atStart).toEqual([`${opened.session}.jsonl`]);
    await made.send("scout", "one");
    await made.send("scout", "two");
    expect(await treeLines(repo.dir, opened.session)).toEqual([{ kind: "post-office", pid: process.pid, startTime: 1 }, { kind: "guardian", pid: 600, startTime: 6 },
      { kind: "process", pid: 601, startTime: 7 }, { kind: "process", pid: 602, startTime: 8 }]);
    expect(events.find((event) => event.type === "tree_record")?.data).toEqual({ listed: false, reason: "query timed out" });
    await made.closeSession("scout");
    expect(treeFiles(repo.dir)).toEqual([]);
  });

  it("starts no CLI when the post office's own identity can't be verified, and the soldier is down (PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    let starts = 0;
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: { ...fakeOps(new Map()), probe: async () => "unknown" }, channelFactory: (options) => { starts++; return idle(options); } }); offices.push(made);
    await expect(made.open("scout")).rejects.toThrow(/Containment failed for .*own identity can't be verified/);
    expect([starts, treeFiles(repo.dir), made.downSoldiers.isDown("scout")]).toEqual([0, [], true]);
  });

  it("sends nothing and takes the soldier down when the guardian's line can't be written (PO-11, PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    let sent = 0;
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), channelFactory: (options) => ({ ...idle(options), guardian: { pid: 600, startTime: 6 },
      async send(text) { sent++; return { status: "completed", text, refusal: false }; } }) }); offices.push(made);
    const opened = await made.open("scout");
    // The record's file becomes a folder, so the next line can't be appended.
    rmSync(v2(repo.dir, "trees", `${opened.session}.jsonl`)); await mkdir(v2(repo.dir, "trees", `${opened.session}.jsonl`));
    const result = await made.send("scout", "first");
    expect(sent).toBe(0);
    expect(result.status).not.toBe("completed");
    expect(result.error?.message ?? "").toMatch(/Containment failed for .*tree record not written/);
    expect(made.downSoldiers.isDown("scout")).toBe(true);
  });

  it("keeps the tree record while a turn's baseline is pending, so a start after a clean close checks it (C6, PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const index = join(repo.dir, ".git", "index");
    let saved: Buffer | undefined;
    const first = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), channelFactory: (options) => ({ ...idle(options),
      async send(text) { saved = await readFile(index); await writeFile(index, "not an index"); return { status: "completed", text, refusal: false }; } }) });
    await first.send("scout", "break");
    await first.close();
    // The tree record behavior 4 wrote stays, with the office's own line, beside the pending baseline.
    expect([treeFiles(repo.dir).length, readdirSync(v2(repo.dir, "turns")).length]).toEqual([1, 1]);
    await writeFile(index, saved!);
    const events: OfficeEvent[] = [];
    const second = await start(repo.dir, fakeOps(new Map([[process.pid, 2]])), events);
    await second.open("scout");
    expect(readdirSync(v2(repo.dir, "turns"))).toEqual([]);
    expect(events.some((event) => event.type === "late_guard" && /checked after its post office stopped/.test((event.data as { line: string }).line))).toBe(true);
  });

  /** A channel whose turn fails containment: its stream closes with `containmentStopped: false` before the result. */
  const leaky = (options: ChannelOptions, guardian?: Identity): NativeChannel => ({ ...idle(options), ...(guardian ? { guardian } : {}),
    async send(text) { options.onEvent({ type: "closed", data: { containmentStopped: false } }); return { status: "completed", text, refusal: false }; } });

  it("holds a containment turn's guard until the named processes end, and the turn is interrupted (C5, PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const alive = new Map([[600, 6]]), ended: number[] = [], events: OfficeEvent[] = [];
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(alive, ended), onEvent: (event) => events.push(event),
      channelFactory: (options) => leaky(options, { pid: 600, startTime: 6 }) });
    // The soldier stays down after a containment failure, so closing the office reports it.
    const result = await made.send("scout", "spawn and leak").finally(() => made.close().catch(() => {}));
    expect([result.status, ended]).toEqual(["interrupted", [600]]);
    expect(result.error?.message).toMatch(/the processes it named have stopped; nothing is applied/);
    expect(events.find((event) => event.type === "containment_turn")?.data).toEqual(expect.objectContaining({ ended: true }));
  });

  it("cuts a containment turn's guard short when no process was named, and says what it can't cover (C5, PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), channelFactory: (options) => leaky(options) });
    const result = await made.send("scout", "leak unnamed").finally(() => made.close().catch(() => {}));
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/may still be running, and what they change won't be on the turn's attribution card/);
  });

  it("records each snapshot with its root, git folder and HEAD as it is made, and drops the record with it (WSP-11, PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const channels: ChannelOptions[] = [];
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], processOps: fakeOps(new Map()),
      channelFactory: (options) => { channels.push(options); return idle(options); } }); offices.push(made);
    const opened = await made.open("scout");
    const read = async (id: string) => JSON.parse(await readFile(v2(repo.dir, "snapshots", `${id}.json`), "utf8")) as { path: string; root: string; gitDir: string; head: string };
    const first = await read(opened.session);
    expect(first.path).toBe(opened.cwd);
    expect([existsSync(first.gitDir), first.head]).toEqual([true, (await git(repo.dir, ["rev-parse", "HEAD"])).trim()]);
    expect(first.path.startsWith(first.root)).toBe(true);
    // A crash restarts on a fresh snapshot: the old one and its record go, the new one is recorded.
    channels[0]!.onEvent({ type: "closed", data: { crash: 1 } });
    await until(() => channels.length === 2);
    await made.send("scout", "after the restart");
    expect(readdirSync(v2(repo.dir, "snapshots"))).toEqual([`${opened.session}-r1.json`]);
    expect([existsSync(first.path), existsSync((await read(`${opened.session}-r1`)).path)]).toEqual([false, true]);
    await made.closeSession("scout");
    expect(readdirSync(v2(repo.dir, "snapshots"))).toEqual([]);
  });

  it("keeps the tree record when a snapshot can't be removed at close, so a later start finishes it (WSP-11, PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const first = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), channelFactory: idle });
    const opened = await first.open("scout");
    // The owner edits the folder's git config while the office runs: the hold holds harness git, so the removal fails.
    const config = join(repo.dir, ".git", "config"), before = await readFile(config, "utf8");
    await writeFile(config, `${before}
[sa-test]
	note = 1
`);
    await first.close().catch(() => {});
    expect([treeFiles(repo.dir), readdirSync(v2(repo.dir, "snapshots"))]).toEqual([[`${opened.session}.jsonl`], [`${opened.session}.json`]]);
    await writeFile(config, before);
    const second = await start(repo.dir, fakeOps(new Map([[process.pid, 2]])), []);
    await second.open("scout");
    expect(readdirSync(v2(repo.dir, "snapshots")).filter((name) => name.startsWith(opened.session))).toEqual([]);
    expect(existsSync(opened.cwd)).toBe(false);
  });

  it("keeps the tree record when a snapshot that was recorded fails to open, so a later start resolves it (WSP-11, PO-1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    let fail = true;
    const gitFactory: GitFactory = (gitRepo) => {
      const harness = new HarnessGit({ repo: gitRepo, hooksDir: join(repo.dir, ".shadow", "v2", "hooks") });
      return { run: async (args, kind, cwd) => fail && args[0] === "worktree" && args[1] === "add" ? { code: 1, stdout: "", stderr: "add failed" } : harness.run(args, kind, cwd) };
    };
    const first = await PostOffice.create({ cwd: repo.dir, credential, roster, gitFactory, processOps: fakeOps(new Map()), channelFactory: idle });
    await expect(first.open("scout")).rejects.toThrow();
    await first.close();
    const [record] = readdirSync(v2(repo.dir, "snapshots"));
    expect([treeFiles(repo.dir), record]).toEqual([[record!.replace(/\.json$/, ".jsonl")], expect.stringMatching(/^session-.*\.json$/)]);
    fail = false;
    const events: OfficeEvent[] = [];
    const second = await start(repo.dir, fakeOps(new Map([[process.pid, 2]])), events);
    await second.open("scout");
    expect(readdirSync(v2(repo.dir, "snapshots"))).not.toContain(record);
    expect(events.some((event) => event.type === "startup" && (event.data as { unresolved?: boolean }).unresolved)).toBe(false);
  });

  it("records a snapshot's git folder before the HEAD read that joins it to the hold, so a kill there is cleaned up at the next start (WSP-11)", async () => {
    const repo = makeRepo(); repos.push(repo);
    // The office is killed during the snapshot's HEAD read: that call never returns.
    const gitFactory: GitFactory = (gitRepo) => {
      const harness = new HarnessGit({ repo: gitRepo, hooksDir: join(repo.dir, ".shadow", "v2", "hooks") });
      const inSnapshot = gitRepo.gitDir.replace(/\\/g, "/").includes("/worktrees/");
      return { run: (args, kind, cwd) => inSnapshot && args[0] === "rev-parse" && args[1] === "HEAD" ? new Promise<never>(() => {}) : harness.run(args, kind, cwd) };
    };
    const first = await PostOffice.create({ cwd: repo.dir, credential, roster, gitFactory, processOps: fakeOps(new Map()), channelFactory: idle });
    void first.open("scout");
    const records = v2(repo.dir, "snapshots");
    let name: string | undefined, record: { path?: string; gitDir?: string } = {};
    for (let tries = 0; !record.gitDir && tries < 100; tries++) {
      await new Promise((done) => setTimeout(done, 100));
      [name] = existsSync(records) ? readdirSync(records) : [];
      if (name) try { record = JSON.parse(readFileSync(join(records, name), "utf8")); } catch { /* mid-write */ }
    }
    expect(record.gitDir).toBeTruthy();
    const second = await start(repo.dir, fakeOps(new Map([[process.pid, 2]])), []);
    // The killed command's outcome was never recorded, so the next start is held until the owner tries again (WSP-10).
    await expect(second.open("scout")).rejects.toThrow(/could not be removed/);
    expect(existsSync(record.path!)).toBe(true);
    await (second as unknown as { hold: { retry(): Promise<void> } }).hold.retry(); // stands in for the owner trying again
    await second.open("scout");
    expect(readdirSync(records)).not.toContain(name);
    expect([existsSync(record.path!), existsSync(record.gitDir!)]).toEqual([false, false]);
  }, 60_000);

  it("reconnects after a containment failure only once the processes it named have stopped (PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const alive = new Map<number, number>(), events: OfficeEvent[] = [], channels: ChannelOptions[] = [];
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(alive, [], { result: "declined" }), onEvent: (event) => events.push(event),
      channelFactory: (options) => { channels.push(options); return { ...idle(options), guardian: { pid: 600, startTime: 6 } }; } }); offices.push(made);
    await made.send("scout", "records the guardian");
    alive.set(600, 6);
    channels[0]!.onEvent({ type: "closed", data: { containmentStopped: false } });
    await expect(made.open("scout")).rejects.toThrow("not confirmed stopped");
    await expect(made.closeSession("scout")).rejects.toThrow("not confirmed stopped");
    expect((events.findLast((event) => event.type === "containment_failed")?.data as { message: string }).message).toMatch(/1 process couldn't be ended \(600 fake 600\)/);
    expect(channels).toHaveLength(1);
    alive.delete(600);
    await made.open("scout");
    expect([channels.length, made.downSoldiers.isDown("scout")]).toEqual([2, false]);
  });

  /**
   * PO-8: a claude channel whose turn `run <ids>` starts those background tasks (`crash` among them ends the CLI's process
   * after its end event, and `<id>!` reports within the turn); `task` sends a later task frame, `followUp` the end of the turn claude takes by itself after one,
   * and `close` waits for `gate` when given.
   */
  async function background(gate?: Promise<void>) {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [], channels: ChannelOptions[] = [];
    const listing: { now: TreeListing } = { now: { status: "listed", processes: [{ pid: 700, startTime: 1 }] } };
    const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: fakeOps(new Map()), backgroundPollMs: 5, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event),
      channelFactory: (options) => { channels.push(options); let crash = false; return { ...idle(options), guardian: { pid: 600, startTime: 6 },
        // The process ends after the turn's end event, before its hold begins: the listing finds it gone.
        list: async () => { if (!crash) return listing.now; crash = false; options.onEvent({ type: "closed", data: {} }); return { status: "ended" as const }; },
        async close() { await gate; },
        async send(text) {
          const words = text.split(" ").slice(1);
          for (const id of words.filter((word) => word !== "crash")) options.onEvent({ type: "raw", data: { type: "system", subtype: "task_started", task_id: id } });
          // `<id>!` ends within the turn, before its end event: claude reports it inside that turn.
          for (const id of words.filter((word) => word.endsWith("!"))) options.onEvent({ type: "raw", data: { type: "system", subtype: "task_notification", task_id: id, status: "completed" } });
          crash = words.includes("crash");
          return { status: "completed", text, refusal: false };
        } }; } }); offices.push(made);
    const task = (subtype: string, id: string, status = "completed") => channels.at(-1)!.onEvent({ type: "raw", data: { type: "system", subtype, task_id: id, status } });
    const followUp = () => channels.at(-1)!.onEvent({ type: "raw", data: { type: "result", subtype: "success", origin: { kind: "task-notification" } } });
    const held = (type: string) => events.filter((event) => event.type === type).map((event) => event.data);
    // A turn whose hold has begun: its first background_work line is out.
    const turn = async (text: string) => {
      const state = { done: false }, before = held("background_work").length;
      const result = made.send("scout", text).finally(() => { state.done = true; });
      await until(() => held("background_work").length > before);
      return { result, state };
    };
    return { repo, made, channels, listing, task, followUp, turn, held, settle: () => new Promise((done) => setTimeout(done, 60)) };
  }

  it("holds the turn and its guard until the last of two overlapping tasks reports, once each (PO-8)", async () => {
    const { repo, task, followUp, turn, held, settle } = await background();
    const run = await turn("run t1 t2");
    await settle();
    expect(run.state.done).toBe(false);
    expect(held("background_work")[0]).toEqual({ tasks: ["t1", "t2"], processes: [] });
    task("task_notification", "t1"); task("task_notification", "t1");
    await settle();
    expect(run.state.done).toBe(false);
    // What the open work changes belongs to the turn: its guard is still open.
    repo.write("late.txt", "written by the background task\n");
    task("task_notification", "t2");
    followUp();
    const result = await run.result;
    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/late\.txt/);
  });

  it("re-lists the tree while held and records joined processes by identity, a reused pid as a new process (PO-8, PO-11)", async () => {
    const { made, listing, task, followUp, turn, held, settle } = await background();
    const opened = await made.open("scout");
    const run = await turn("run t1");
    listing.now = { status: "listed", processes: [{ pid: 700, startTime: 1 }, { pid: 701, startTime: 2 }] };
    await until(() => held("background_work").length === 2);
    // pid 700 ended and was reused by another process: same pid, a new start time.
    listing.now = { status: "listed", processes: [{ pid: 701, startTime: 2 }, { pid: 700, startTime: 9 }] };
    await until(() => held("background_work").length === 3);
    await settle();
    task("task_notification", "t1");
    followUp();
    // Review 282 C5: the processes that joined while the task ran are held for their own lifetime, past its end and follow-up.
    await settle();
    expect(run.state.done).toBe(false);
    listing.now = { status: "listed", processes: [{ pid: 701, startTime: 2 }] };
    await settle();
    expect(run.state.done).toBe(false);
    listing.now = { status: "listed", processes: [] };
    await run.result;
    expect(held("background_work").slice(1, 3)).toEqual([{ tasks: ["t1"], processes: [{ pid: 701, startTime: 2 }], line: "◐ 1 process still running" },
      { tasks: ["t1"], processes: [{ pid: 700, startTime: 9 }], line: "◐ 2 processes still running" }]);
    expect(await treeLines(made.root, opened.session)).toEqual(expect.arrayContaining([{ kind: "process", pid: 701, startTime: 2 }, { kind: "process", pid: 700, startTime: 9 }]));
    // w514: a process that exits mid-hold lowers the running count; the last one's exit leaves no line.
    expect(held("background_work").slice(3, 5)).toEqual([{ tasks: [], processes: [], exited: [{ pid: 700, startTime: 9 }], line: "◐ 1 process still running" },
      { tasks: [], processes: [], exited: [{ pid: 701, startTime: 2 }] }]);
    expect(held("background_work").at(-1)).toEqual({ ended: true, joined: [{ pid: 701, startTime: 2 }, { pid: 700, startTime: 9 }] });
    // A notification before its start (out of order) never opens a task; a listing with no change records nothing.
    task("task_notification", "t3");
    expect((await made.send("scout", "run t3")).status).toBe("completed");
    expect(held("background_work")).toHaveLength(6);
  });

  it("ends the hold when the stream dies, the owner stops it or the session closes on a task that never reports (PO-8)", async () => {
    const { made, channels, turn, held, settle } = await background();
    const died = await turn("run t1");
    channels[0]!.onEvent({ type: "closed", data: {} });
    expect((await died.result).error?.message).toMatch(/process ended before background task t1 reported; nothing is applied/);
    await until(() => held("restarted").length === 1);
    expect(channels).toHaveLength(2);
    const stopped = await turn("run t2");
    await made.interrupt("scout");
    const result = await stopped.result;
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/background task t2 was still running/);
    const never = await turn("run t3");
    await settle();
    expect(never.state.done).toBe(false);
    await made.closeSession("scout");
    expect(never.state.done).toBe(true);
  });
  it("reports a crash that cleared the tasks before the hold began, and only on that turn (PO-8, review 215 C1)", async () => {
    const { made, channels, task, followUp, turn, held } = await background();
    const crashed = await made.send("scout", "run t1 crash");
    expect(crashed.status).toBe("interrupted");
    expect(crashed.error?.message).toMatch(/process ended before background task t1 reported; nothing is applied/);
    await until(() => held("restarted").length === 1);
    expect(channels).toHaveLength(2);
    // A later turn whose own task reported is never interrupted for the dead process's task.
    const later = await turn("run t2");
    task("task_notification", "t2"); followUp();
    const result = await later.result;
    expect([result.status, result.error]).toEqual(["completed", undefined]);
  });

  it("keeps the guard open through the turn claude takes by itself after a task reports; a stopped task gets none (PO-8, review 215 C2)", async () => {
    const { repo, task, followUp, turn, settle } = await background();
    const run = await turn("run t1");
    task("task_notification", "t1");
    await settle();
    expect(run.state.done).toBe(false);
    // claude's follow-up turn edits a file: that change belongs to the same message.
    repo.write("follow.txt", "written by claude's follow-up turn\n");
    followUp();
    const result = await run.result;
    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/follow\.txt/);
    // A fresh office, as a failed guard leaves its change for the owner.
    const next = await background();
    const stopped = await next.turn("run t2");
    next.task("task_notification", "t2", "stopped");
    expect((await stopped.result).status).toBe("completed");
    // A task that reports within its turn gets no follow-up turn, so nothing is held (self-review).
    expect((await next.made.send("scout", "run q!")).status).toBe("completed");
    // The owner stops the message during the follow-up turn: it is interrupted, and the next turn waits for that result.
    const cut = await next.turn("run t4");
    next.task("task_notification", "t4");
    await next.made.interrupt("scout");
    expect((await cut.result).error?.message).toMatch(/claude took after its background work; that turn can't be stopped yet/);
    const waits = await next.turn("run");
    await settle();
    expect(waits.state.done).toBe(false);
    next.followUp();
    expect((await waits.result).status).toBe("completed");
    // The CLI's process ends during the follow-up turn: the turn is not completed.
    const dies = await next.turn("run t3");
    next.task("task_notification", "t3");
    await settle();
    expect(dies.state.done).toBe(false);
    next.channels.at(-1)!.onEvent({ type: "closed", data: {} });
    expect((await dies.result).error?.message).toMatch(/process ended before the turn claude took after its background work ended; nothing is applied/);
  });

  it("knows a process by its creation time too, and holds a closing turn until teardown ends (PO-8, PO-16)", async () => {
    let open!: () => void;
    const gate = new Promise<void>((done) => { open = done; });
    const { made, listing, turn, held, settle } = await background(gate);
    const run = await turn("run t1");
    listing.now = { status: "listed", processes: [{ pid: 700, startTime: 1 }, { pid: 701, startTime: 2, creationTime: "10" }] };
    await until(() => held("background_work").length === 2);
    // Same pid and start time, another creation time: another process.
    listing.now = { status: "listed", processes: [{ pid: 700, startTime: 1 }, { pid: 701, startTime: 2, creationTime: "11" }] };
    await until(() => held("background_work").length === 3);
    expect(held("background_work")[2]).toEqual({ tasks: ["t1"], processes: [{ pid: 701, startTime: 2, creationTime: "11" }], exited: [{ pid: 701, startTime: 2, creationTime: "10" }], line: "◐ 1 process still running" });
    const closing = made.closeSession("scout");
    await settle();
    // The guard stays open until the tree's teardown has its outcome.
    expect(run.state.done).toBe(false);
    open();
    await closing;
    expect(run.state.done).toBe(true);
  });

  it("ends a hold when the CLI's process ends with its tree not confirmed stopped, and leaves the soldier down (PO-8, PO-15)", async () => {
    const { made, channels, turn, held } = await background();
    const run = await turn("run t1");
    channels[0]!.onEvent({ type: "closed", data: { containmentStopped: false } });
    const result = await run.result;
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/process ended before background task t1 reported/);
    expect(result.error?.message).toMatch(/containment failed/);
    expect(held("down")).toHaveLength(1);
    expect(channels).toHaveLength(1);
    // The office keeps the soldier down: closing it names what it could not confirm stopped.
    await expect(offices.splice(offices.indexOf(made), 1)[0]!.close()).rejects.toThrow(/could not be closed/);
  });
});
