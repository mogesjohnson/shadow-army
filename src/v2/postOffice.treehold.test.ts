// PO-8 "Work left running" for codex and grok, M2-AC9's child the fake does not report as a task: a process that joined the
// CLI's tree during the turn holds the turn, its guard open, until it exits; one in the tree at the turn's start is a session
// service and holds nothing. Both CLIs are fakes on in-memory streams with a fake tree and fake process operations; nothing
// here runs a real codex or grok, or ends a real process. grok: untested (no subscription), so its fake is the only evidence.
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRoster } from "../core/roster.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { CodexChannel } from "./codex.js";
import type { Identity } from "./contain/trees.js";
import { credential } from "./fixture-main.testutil.js";
import { GrokChannel } from "./grok.js";
import { PostOffice, TrustNeeded, type OfficeEvent } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";
import * as managedProcesses from "./processTree.js";

useOfficeHooks();
const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

type Frame = Record<string, any>;
const THREAD = "01a24852-b536-7a52-8109-8f4b03de8412", SESSION = "01a183c7-5b2e-7c30-ac1e-13815a77a3eb";
const real = managedProcesses.spawnManagedProcess;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500; tries++) { if (check()) return; await wait(10); }
  throw new Error("expected state not reached");
}

/** A fake codex or grok whose tree is `tree`; `onTurn` runs before each end event with the CLI's folder. */
function fakeVendors(tree: Identity[], onTurn: (cwd: string) => void) {
  vi.spyOn(managedProcesses, "spawnManagedProcess").mockImplementation(async (options) => {
    const args = options.args ?? [], codex = args.includes("app-server");
    if (!codex && !args.includes("stdio")) return real(options);
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const emit = (frame: Frame) => stdout.write(`${JSON.stringify(codex ? frame : { jsonrpc: "2.0", ...frame })}\n`);
    let turns = 0, buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
        const frame = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        if (frame.method === "initialize") emit({ id: frame.id, result: codex ? { userAgent: "shadow_army/0.172.0", platformOs: "windows" } : { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [], _meta: { agentVersion: "1.0.70" } } });
        if (frame.method === "thread/start") emit({ id: frame.id, result: { thread: { id: THREAD, cliVersion: "0.172.0", status: { type: "idle" } }, model: frame.params.model } });
        if (frame.method === "session/new") emit({ id: frame.id, result: { sessionId: SESSION, models: null, configOptions: [{ id: "model", currentValue: "grok-test" }] } });
        if (frame.method === "session/set_config_option") emit({ id: frame.id, result: {} });
        if (frame.method === "turn/start") {
          const turn = `turn-${++turns}`;
          emit({ id: frame.id, result: { turn: { id: turn, items: [], status: "inProgress", error: null } } });
          onTurn(options.cwd!);
          emit({ method: "turn/completed", params: { threadId: THREAD, turn: { id: turn, items: [], status: "completed", error: null } } });
        }
        if (frame.method === "session/prompt") { onTurn(options.cwd!); emit({ id: frame.id, result: { stopReason: "end_turn" } }); }
      }
    });
    let exit!: (value: { code: number | null; signal: null }) => void;
    return { pid: 1, stdin, stdout, stderr, exited: new Promise((resolve) => { exit = resolve; }), droppedPath: [],
      list: async () => ({ status: "listed" as const, processes: [...tree] }),
      close: async () => { tree.splice(0); stdout.end(); stderr.end(); exit({ code: 0, signal: null }); } } as never;
  });
}

/** The trusted office with fake process operations over `tree`: an end removes the process, as PO-11's identity check allows. */
async function office(tree: Identity[], ended: number[], declined = false) {
  vi.stubEnv("SHADOW_POLICY", undefined);
  const repo = makeRepo(); repos.push(repo);
  const events: OfficeEvent[] = [];
  const home = await mkdtemp(join(homedir(), ".sa-test-treehold-home-")); homes.push(home);
  const command = { file: process.execPath };
  const processOps = { platform: "linux" as const, trust: null, commandOf: async (pid: number) => `fake ${pid}`, wait: async () => {}, now: () => 0,
    probe: async (pid: number) => pid === process.pid ? 1 : tree.find((one) => one.pid === pid)?.startTime ?? "absent" as const,
    endIdentity: async (target: Identity) => { if (declined) return "declined" as const; ended.push(target.pid); tree.splice(0, tree.length, ...tree.filter((one) => one.pid !== target.pid)); return "ended" as const; } };
  const made = await PostOffice.create({ cwd: repo.dir, credential, trustHome: home, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event),
    roster: makeRoster({ cody: { cli: "codex", model: "gpt-test", roles: ["build"], write: true, autonomy: "auto" }, gro: { cli: "grok", model: "grok-test", roles: ["build"], write: true, autonomy: "supervised" } }),
    processOps: processOps as never, backgroundPollMs: 10, treeNoticeMs: 1_000,
    codexFactory: (options) => new CodexChannel({ ...options, command }), grokFactory: (options) => new GrokChannel({ ...options, command }) });
  offices.push(made);
  const shown = await made.armyTrusted().then(() => undefined, (error: unknown) => error);
  if (shown instanceof TrustNeeded) await made.trust(shown.answer.trust.card, shown.answer.trust.rows.flatMap((row) => row.kind === "file" ? [row.hash] : []));
  else if (shown) throw shown;
  const of = (type: string) => events.filter((event) => event.type === type).map((event) => event.data as Record<string, any>);
  return { made, of };
}

const CHILD = { pid: 900, startTime: 90 }, SERVICE = { pid: 800, startTime: 80 };

describe.each(["cody", "gro"] as const)("PO-8: %s's turn waits for a process it started (M2-AC9)", (key) => {
  it("holds the turn, guard open, until the child exits; its late write is that turn's, and the soldier takes no other message meanwhile", async () => {
    const tree: Identity[] = [];
    let cwd = "", turns = 0;
    fakeVendors(tree, (folder) => { cwd = folder; if (++turns === 1) tree.push(CHILD); });
    const { made, of } = await office(tree, []);
    await made.open(key);
    let done = false;
    const first = made.send(key, "start a detached job").finally(() => { done = true; });
    await until(() => of("background_work").length > 0);
    expect(of("background_work")[0]).toMatchObject({ processes: [CHILD], line: "◐ 1 process still running" });
    // Until MSG-3's queue (M3), a message to a soldier whose turn is held is refused, not run beside it.
    await expect(made.send(key, "next")).rejects.toThrow(/already has a running turn/);
    await wait(80);
    expect(done).toBe(false);
    // The child writes after the end event, then exits.
    writeFileSync(join(cwd, "late.txt"), "written after the end event\n");
    tree.splice(0);
    expect((await first).status).toBe("completed");
    expect(of("read_violation")[0]).toMatchObject({ files: ["late.txt"] });
    // The next turn runs once the hold is over, and starts no child, so nothing holds it.
    expect((await made.send(key, "next")).status).toBe("completed");
    expect(of("read_violation")).toHaveLength(1);
  }, 60_000);

  it("is not held by a process already in the tree at the turn's start (a session service), which keeps running", async () => {
    const tree: Identity[] = [SERVICE];
    fakeVendors(tree, () => {});
    const { made, of } = await office(tree, []);
    await made.open(key);
    expect((await made.send(key, "hello")).status).toBe("completed");
    expect([of("background_work"), tree]).toEqual([[], [SERVICE]]);
  }, 60_000);

  it("tells the owner once after the limit, never ends the child by itself, and s ends it; the message is interrupted", async () => {
    const tree: Identity[] = [SERVICE], ended: number[] = [];
    fakeVendors(tree, () => { if (tree.length === 1) tree.push(CHILD); });
    const { made, of } = await office(tree, ended);
    await made.open(key);
    let done = false;
    const run = made.send(key, "start a job that never ends").finally(() => { done = true; });
    await until(() => of("notice").some((one) => one.kind === "background_processes"));
    await wait(80);
    expect(of("notice").filter((one) => one.kind === "background_processes")).toEqual([{ kind: "background_processes", message: `${key}: 1 process the turn started is still running after 1 s; s stops it` }]);
    expect([done, ended]).toEqual([false, []]);
    await made.interrupt(key);
    const result = await run;
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/the turn was stopped, and 1 process it started was ended; nothing is applied/);
    // Only the turn's own process is ended; the session service runs on.
    expect([ended, tree]).toEqual([[CHILD.pid], [SERVICE]]);
  }, 60_000);

  it("reports a process s could not end within PO-10's 10 s and lets the turn go, interrupted", async () => {
    const tree: Identity[] = [], ended: number[] = [];
    fakeVendors(tree, () => { if (!tree.length) tree.push(CHILD); });
    const { made, of } = await office(tree, ended, true);
    await made.open(key);
    const run = made.send(key, "start a job");
    await until(() => of("background_work").length > 0);
    await made.interrupt(key);
    const result = await run;
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/1 process it started could not be ended \(pid 900\), so the session was closed to end it/);
    // Review 282 C3: closing the CLI's tree ends it; a reconnect starts again once nothing the record names runs.
    expect(tree).toEqual([]);
    await made.open(key);
  }, 60_000);

  it("ends a held turn as interrupted when the session closes", async () => {
    const tree: Identity[] = [];
    fakeVendors(tree, () => { if (!tree.length) tree.push(CHILD); });
    const { made, of } = await office(tree, []);
    await made.open(key);
    const run = made.send(key, "start a job");
    await until(() => of("background_work").length > 0);
    await made.closeSession(key);
    expect((await run).error?.message).toMatch(/process ended before 1 process the turn started had exited; nothing is applied/);
  }, 60_000);
});
