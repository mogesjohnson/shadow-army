import * as fsPromises from "node:fs/promises";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { git } from "../workspace/git.js";
import { Locks } from "../workspace/locks.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import { windowsOnly } from "./windowsOnly.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { ClaudeChannel } from "./claude.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, factory, roster, until } from "./fixture-main.testutil.js";
import { offices, repos, breakLogs, sessionLogFailures, useOfficeHooks } from "./postOffice.testutil.js";

// A pass-through wrapper, so one test can fail the removal of Claude's instruction folder at a stop (#111 C19).
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rm: vi.fn(real.rm) };
});
useOfficeHooks();


describe("M1a write path: claims, claim audit and checkout guard (M1-AC24, M1-AC26, M1-AC27)", () => {
  const builders = makeRoster({
    tank: { cli: "claude", model: "synthetic", roles: ["build"], write: true },
    medic: { cli: "claude", model: "synthetic", roles: ["build"], write: true },
    scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false },
  });
  /** A channel that writes the given files into the cwd it was started in, and records what it saw. */
  async function writer(files: Record<string, string>, extra?: (cwd: string, repo: ReturnType<typeof makeRepo>) => Promise<void>) {
    const repo = makeRepo(); repos.push(repo);
    const started: ChannelOptions[] = [];
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => {
      started.push(options);
      return { async send() {
        for (const [name, body] of Object.entries(files)) { await mkdir(dirname(join(options.cwd, name)), { recursive: true }); await writeFile(join(options.cwd, name), body); }
        await extra?.(options.cwd, repo);
        return { status: "completed", text: "done", refusal: false };
      }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(office);
    return { repo, office, started, events };
  }

  it("runs a claims turn in its own worktree on a shadow branch, with write instructions and one process across two turns", async () => {
    const { repo, office, started } = await writer({ "src/a.ts": "changed\n" });
    const opened = await office.open("tank", { claims: ["src/**"] });
    expect(opened.branch).toMatch(/^shadow\//);
    expect(opened.cwd).toContain(".shadow");
    expect(opened.cwd).not.toBe(repo.dir);
    expect(started).toHaveLength(1);
    expect(started[0]!.instructions).not.toContain("read-only session");
    const first = await office.send("tank", "edit", { claims: ["src/**"] });
    const second = await office.send("tank", "edit again");
    expect(first.write?.applicable).toBe(true);
    expect(second.write?.branch).toBe(opened.branch);
    // The second turn wrote the same bytes: the earlier turn's commit is not this turn's change.
    expect(second.write?.applicable).toBe(false);
    expect(second.write?.reason).toBe("the soldier changed nothing");
    expect(started).toHaveLength(1);
    // The first turn's audited change reaches the owner's folder uncommitted (B4, M1-AC28).
    expect(first.write?.apply?.applied).toBe(true);
    expect(await readFile(join(repo.dir, "src/a.ts"), "utf8")).toBe("changed\n");
  }, 30_000);

  it("reverts a file outside the claims, names it, and commits only the claimed change with its diff", async () => {
    const { office } = await writer({ "src/a.ts": "claimed edit\n", "README.md": "out of scope\n", "notes.txt": "new and unclaimed\n" });
    const result = await office.send("tank", "edit", { claims: ["src/a.ts"] });
    const write = result.write!;
    expect(result.status).toBe("completed");
    expect(write.outOfScope.sort()).toEqual(["README.md", "notes.txt"]);
    expect(write.reverted).toBe(true);
    expect(write.inScope).toEqual(["src/a.ts"]);
    expect(write.applicable).toBe(true);
    expect(write.diff).toContain("+claimed edit");
    expect(write.diff).not.toContain("out of scope");
    expect(await readFile(join(write.worktree, "README.md"), "utf8")).toBe("hello\n");
    await expect(readFile(join(write.worktree, "notes.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const changed = (await git(write.worktree, ["diff", "--name-only", write.base, "HEAD"])).trim();
    expect(changed).toBe("src/a.ts");
  }, 30_000);

  it("fails the turn and applies nothing when the owner's folder changes during it, naming the path", async () => {
    const { office, events } = await writer({ "src/a.ts": "claimed edit\n" }, async (_cwd, owner) => { owner.write("README.md", "changed under the turn\n"); });
    const result = await office.send("tank", "edit", { claims: ["src/a.ts"] });
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("README.md");
    expect(result.write?.applicable).toBe(false);
    expect(result.write?.reason).toContain("README.md");
    expect((events.find((event) => event.type === "guard")!.data as { changes: string[] }).changes.join(" ")).toContain("README.md");
    await expect(office.send("tank", "again")).rejects.toThrow("reconnect explicitly");
  }, 30_000);

  it("raises nothing for an edit made between turns, and a shadow branch is no change", async () => {
    let turn = 0;
    const { repo, office } = await writer({}, async (cwd) => { await writeFile(join(cwd, "src/a.ts"), `claimed edit ${++turn}\n`); });
    expect((await office.send("tank", "edit", { claims: ["src/a.ts"] })).write?.applicable).toBe(true);
    repo.write("README.md", "owner edit between turns\n");
    const second = await office.send("tank", "edit again");
    expect(second.status).toBe("completed");
    expect(second.write?.applicable).toBe(true);
  }, 30_000);

  it("carries an apply queued ahead of a finishing turn's guard into that turn's baseline (review 15 C7)", async () => {
    const repo = makeRepo(); repos.push(repo);
    let releaseMedic!: () => void;
    const medicGate = new Promise<void>((done) => { releaseMedic = done; });
    let medicSending = false;
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, channelFactory: (options): NativeChannel => {
      return { async send(text) {
        if (text.includes("edit b")) { medicSending = true; await medicGate; await writeFile(join(options.cwd, "src", "b.ts"), "medic\n"); }
        else await writeFile(join(options.cwd, "src", "a.ts"), "tank\n");
        return { status: "completed", text: "done", refusal: false };
      }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(office);
    // Opening a write session can outlast `until`'s 6 s on a loaded Windows machine; the test's own timeout bounds this wait.
    const settle = async (check: () => boolean) => { while (!check()) await new Promise((done) => setTimeout(done, 10)); };
    // Exclusive calls: medic's start (1), tank's start (2), tank's guard (3), tank's apply (4), medic's guard (5).
    // Tank's apply waits until medic's turn has returned and queued its guard, so medic's guard runs after the apply.
    const inner = office as unknown as { exclusive: <T>(fn: () => Promise<T>) => Promise<T> };
    const exclusive = inner.exclusive.bind(office);
    let calls = 0;
    inner.exclusive = (fn) => {
      const call = ++calls;
      return exclusive(async () => { if (call === 4) { releaseMedic(); await settle(() => calls >= 5); } return fn(); });
    };
    const medic = office.send("medic", "edit b", { claims: ["src/b.ts"] });
    await settle(() => medicSending);
    const tank = await office.send("tank", "edit a", { claims: ["src/a.ts"] }).finally(releaseMedic);
    expect(tank.write?.apply?.applied).toBe(true);
    const result = await medic;
    expect(result.error?.message ?? "").not.toContain("src/a.ts");
    expect(result.status).toBe("completed");
    expect(result.write?.applicable).toBe(true);
  }, 120_000);

  it("refuses overlapping claims naming the holder, and claims for a soldier that cannot write, starting nothing", async () => {
    const { office, started } = await writer({ "src/a.ts": "x\n" });
    await office.open("tank", { claims: ["src/**"] });
    await expect(office.open("medic", { claims: ["src/a.ts"] })).rejects.toThrow(/tank/);
    await expect(office.open("scout", { claims: ["src/a.ts"] })).rejects.toThrow("cannot write");
    await expect(office.send("tank", "x", { claims: ["README.md"] })).rejects.toThrow("holds claims");
    await expect(office.send("medic", "x", { claims: ["../outside"] })).rejects.toThrow();
    expect(started).toHaveLength(1);
  }, 30_000);

  // #111 C19: a confirmed stop whose temp folder stays is a clean close: claims are released and the soldier reopens.
  windowsOnly("releases claims and reopens after a confirmed stop whose temp folder cannot be removed (#111 C19)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, onEvent: (event) => events.push(event),
      channelFactory: (options) => new ClaudeChannel({ ...options, command: { file: process.execPath, args: [resolve("test/fakes/claude.mjs")] } }) });
    offices.push(office);
    const remove = vi.mocked(fsPromises.rm);
    const realRm = remove.getMockImplementation()! as typeof rm;
    const left: string[] = [];
    try {
      await office.open("tank", { claims: ["src/**"] });
      remove.mockImplementation((async (path: string, options?: object) => {
        if (!/shadow-claude-instructions-/.test(String(path))) return realRm(path, options);
        left.push(String(path));
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }) as typeof rm);
      await expect(office.closeSession("tank")).resolves.toBeUndefined();
      remove.mockImplementation(realRm);
      expect(left).not.toHaveLength(0);
      expect(events.some((event) => event.type === "down")).toBe(false);
      await expect(office.open("medic", { claims: ["src/a.ts"] })).resolves.toBeDefined();
      await office.closeSession("medic");
      await expect(office.open("tank", { claims: ["src/**"] })).resolves.toBeDefined();
    } finally {
      remove.mockImplementation(realRm);
      await Promise.all(left.map((path) => realRm(path, { recursive: true, force: true })));
    }
  }, 45_000);

  windowsOnly("keeps the claimed work of a cut-short turn on the branch, unusable until the owner decides", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, onEvent: (event) => events.push(event), channelFactory: factory }); offices.push(office);
    const opened = await office.open("tank", { claims: ["partial.txt"] });
    const pending = office.send("tank", "partial");
    await until(() => events.some((event) => event.type === "tool_call"));
    await office.interrupt("tank");
    const result = await pending;
    expect(result.status).not.toBe("completed");
    expect(result.write?.applicable).toBe(false);
    expect(result.write?.inScope).toEqual(["partial.txt"]);
    expect(result.write?.worktree).toBe(opened.cwd);
    expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("partial edit\n");
  }, 30_000);
  // PO-7 / PO-16 / PO-15: the close path removes an ended tree's record; a close that throws keeps it and the soldier down.
  it.each([["ends", false], ["throws", true]] as const)("on shutdown, a tree that %s has its record handled (M1b-23)", async (_name, throws) => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event), channelFactory: (): NativeChannel => ({
      async send() { return { status: "completed", text: "", refusal: false }; }, async interrupt() {}, async respondApproval() {},
      async close() { if (throws) throw new Error("tree not empty: 4120 node child.js"); },
    }) });
    let removed = 0;
    try {
      await office.open("scout");
      (office as unknown as { sessions: Map<string, { tree?: unknown }> }).sessions.get("scout")!.tree = { remove: async () => { removed++; } };
      if (throws) await expect(office.close()).rejects.toBeInstanceOf(AggregateError);
      else await office.close();
      expect(removed).toBe(throws ? 0 : 1);
      expect(office.downSoldiers.isDown("scout")).toBe(throws);
      const failed = events.find((event) => event.type === "containment_failed");
      if (throws) expect((failed!.data as { message: string }).message).toMatch(/^Containment failed for .+: tree not empty: 4120 node child\.js\. .+ is down and won't restart by itself\.$/);
      else expect(failed).toBeUndefined();
    } finally { await office.close().catch(() => {}); }
  }, 30_000);

  it("C1: a no-op turn after an interrupted one never makes the retained edit applicable; reconnecting starts fresh", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: builders, onEvent: (event) => events.push(event), channelFactory: factory }); offices.push(office);
    const opened = await office.open("tank", { claims: ["partial.txt"] });
    const pending = office.send("tank", "partial");
    await until(() => events.some((event) => event.type === "tool_call"));
    await office.interrupt("tank");
    const first = await pending;
    expect(first.write?.applicable).toBe(false);
    expect(first.write?.reason).toContain("reconnect");
    await expect(office.send("tank", "inspect")).rejects.toThrow("reconnect explicitly");
    const reopened = await office.open("tank", { claims: ["partial.txt"] });
    expect(reopened.cwd).not.toBe(opened.cwd);
    const noop = await office.send("tank", "inspect");
    expect(noop.status).toBe("completed");
    expect(noop.write?.applicable).toBe(false);
    expect(noop.write?.diff).not.toContain("partial edit");
    expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("partial edit\n");
  }, 30_000);

  it("C2: a send that overlaps a pending open with different claims is refused before any brief is sent", async () => {
    const { repo, office, started } = await writer({ "README.md": "edited under the wrong claims\n" });
    const [opened, sent] = await Promise.allSettled([office.open("tank", { claims: ["src/a.ts"] }), office.send("tank", "edit", { claims: ["README.md"] })]);
    expect(opened.status).toBe("fulfilled");
    expect(sent.status).toBe("rejected");
    expect(String((sent as PromiseRejectedResult).reason)).toContain("holds claims");
    expect(started).toHaveLength(1);
    const worktree = (opened as PromiseFulfilledResult<{ cwd: string }>).value.cwd;
    expect(await readFile(join(worktree, "README.md"), "utf8")).toBe("hello\n");
    expect(await readFile(join(repo.dir, "README.md"), "utf8")).toBe("hello\n");
  }, 30_000);

  it("C3: keeps the claims lease alive across turns, and fails closed once it expired and changed hands (fake clock)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let turn = 0;
    const { repo, office, events } = await writer({}, async (cwd) => { await writeFile(join(cwd, "src/a.ts"), `edit ${++turn}\n`); });
    const locks = new Locks(join(repo.dir, ".shadow"));
    expect((await office.send("tank", "edit", { claims: ["src/a.ts"] })).write?.applicable).toBe(true);
    // The owner keeps the first turn, so the second turn's apply meets no uncommitted change (#99 C1 takes a refused apply down).
    await git(repo.dir, ["commit", "-qam", "keep the first turn"]);
    // The first audit stopped v1's heartbeat; the office's own keeps the lease for 80 minutes past a 60-minute TTL.
    for (let step = 0; step < 4; step++) {
      const before = (await locks.list())[0]!.expiresAt;
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await until(async () => ((await locks.list())[0]?.expiresAt ?? 0) > before);
    }
    await expect(locks.acquire({ owner: "medic", claims: ["src/a.ts"] })).rejects.toThrow(/tank/);
    expect((await office.send("tank", "edit")).write?.applicable).toBe(true);
    // A lease that expires without renewal (the process slept) is taken by another soldier.
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await locks.acquire({ owner: "medic", claims: ["src/a.ts"], ttlMs: 60 * 60_000 });
    await expect(office.send("tank", "edit")).rejects.toThrow("lease was lost");
    expect(turn).toBe(2);
    expect(events.some((event) => event.type === "down")).toBe(true);
  }, 30_000);

  it("reports a held opened-record gap unmarked when the send ends on a lost lease before its opening (C29, PO-5)", async () => {
    const { repo, office, events } = await writer({});
    // A file where the logs folder belongs: the `opened` record's write and its retry fail.
    await breakLogs(office, join(repo.dir, ".shadow", "v2", "logs"));
    await office.open("tank", { claims: ["src/a.ts"] });
    const held = (office as unknown as { heldGaps: Map<string, Error> }).heldGaps;
    // The renewal fails only once the send holds the opened-record gap, so the send ends before run() could account for it.
    const renew = vi.spyOn(Locks.prototype, "renew").mockImplementation(async () => { await until(() => held.size > 0); return false; });
    try {
      await expect(office.send("tank", "edit")).rejects.toThrow("lease was lost");
    } finally { renew.mockRestore(); }
    const failed = sessionLogFailures(events);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ soldier: "tank" });
    expect(failed[0]!.data).not.toHaveProperty("refused");
    expect(held.size).toBe(0);
    // The office stays open: the lost lease takes only that session down.
    expect(() => (office as unknown as { check: () => void }).check()).not.toThrow();
  }, 30_000);

  it("refuses the send with no opening written when the renewal just before the opening fails (C31, WSP-2)", async () => {
    let delivered = 0;
    const { repo, office } = await writer({}, async () => { delivered++; });
    const opened = await office.open("tank", { claims: ["src/a.ts"] });
    // send()'s own renewal passes; the one in run(), after the guard preparation, fails.
    let renewals = 0;
    const renew = vi.spyOn(Locks.prototype, "renew").mockImplementation(async () => ++renewals === 1);
    try {
      await expect(office.send("tank", "edit")).rejects.toThrow("lease was lost");
    } finally { renew.mockRestore(); }
    expect(renewals).toBe(2);
    expect(delivered).toBe(0);
    const log = await readFile(join(repo.dir, ".shadow", "v2", "logs", `${opened.session}.jsonl`), "utf8");
    expect(log).not.toContain('"turn_started"');
  }, 30_000);
});
