import { checkLauncherSum, type TreeListing } from "./contain/windows.js";
import type { Identity } from "./contain/trees.js";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { armyMark, type GitFactory } from "./snapshot.js";
import { HarnessGit } from "./git/harness.js";
import { HarnessHold } from "./git/hold.js";
import { git } from "../workspace/git.js";
import { Locks } from "../workspace/locks.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { makeRoster } from "../core/roster.testutil.js";
import { windowsOnly } from "./windowsOnly.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { ClaudeChannel } from "./claude.js";
import * as managedProcesses from "./processTree.js";
import { buildStandingInstructions, estimateInstructionTokens, MAX_INSTRUCTION_TOKENS } from "./instructions.js";
import type { EndResult, SweepOps } from "./contain/sweep.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, factory, roster, until } from "./fixture-main.testutil.js";

// WSP-11: snapshots go outside the folder; these tests keep theirs in a folder of their own in the home.
const snapshots = mkdtempSync(join(homedir(), ".sa-test-snapshots-"));
process.env.SHADOW_ARMY_SNAPSHOTS = snapshots;
afterAll(() => rmSync(snapshots, { recursive: true, force: true }));
// A pass-through wrapper, so one test can fail the removal of Claude's instruction folder at a stop (#111 C19).
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rm: vi.fn(real.rm) };
});
const offices: PostOffice[] = [];
const repos: ReturnType<typeof makeRepo>[] = [];
async function setup(onSend?: (text: string, repo: ReturnType<typeof makeRepo>) => void) {
  const repo = makeRepo(); repos.push(repo);
  repo.write("src/a.ts", "owner's uncommitted work\n");
  const events: OfficeEvent[] = [];
  const deliveries: string[] = [];
  const responses: unknown[] = [];
  const office = await PostOffice.create({ cwd: repo.dir, credential, roster, channelFactory: (options) => {
    const native = factory(options);
    return { send(text) { deliveries.push(text); onSend?.(text, repo); return native.send(text); }, interrupt: () => native.interrupt(), respondApproval: (id, response) => { responses.push(response); return native.respondApproval(id, response); }, close: () => native.close() };
  }, onEvent: (event) => events.push(event) });
  offices.push(office);
  return { repo, office, events, deliveries, responses };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(offices.splice(0).map((office) => office.close()));
  repos.splice(0).forEach((repo) => repo.cleanup());
});

/** Puts a file where the logs folder belongs, once the office's queued log writes are done: one of them would make the folder again. */
async function breakLogs(office: PostOffice, dir: string): Promise<void> {
  const queue = office as unknown as { logPending: Promise<void> };
  for (let pending = queue.logPending; ; pending = queue.logPending) { await pending; if (pending === queue.logPending) break; }
  await rm(dir, { recursive: true, force: true });
  await writeFile(dir, "not a folder");
}

/** `log_failed` notices for session logs. The harness hold records to the office log, which a broken folder fails too (C32). */
function sessionLogFailures(events: OfficeEvent[]): OfficeEvent[] {
  return events.filter((event) => event.type === "log_failed" && (event.data as { log: string }).log !== "post-office");
}

describe("M1 office integration with synthetic native processes", () => {
  windowsOnly("keeps two messages in one process, preserves owner changes and redacts credentials in replies, events and logs", async () => {
    const { repo, office, events, deliveries } = await setup();
    const first = await office.send("scout", "inspect");
    const second = await office.send("scout", "inspect");
    expect(JSON.parse(first.text).pid).toBe(JSON.parse(second.text).pid);
    expect(JSON.parse(second.text).history).toEqual(["inspect", "inspect"]);
    expect(JSON.parse(second.text).args.join(" ")).not.toContain(credential);
    const secret = await office.send("scout", `echo ${credential}`);
    expect(secret.text).toContain("[redacted]");
    await office.send("scout", `echo ${credential.toUpperCase()}`);
    const inspected = JSON.parse((await office.send("scout", "inspect")).text);
    expect(inspected.history).toContain("echo [redacted]");
    expect(inspected.history.join(" ").toLowerCase()).not.toContain(credential);
    // Inspecting only office replies could hide an input leak because replies are redacted too.
    expect(deliveries.join(" ").toLowerCase()).not.toContain(credential);
    expect(deliveries.filter((text) => text === "echo [redacted]")).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain(credential);
    await office.close();
    const logs = join(repo.dir, ".shadow", "v2", "logs");
    for (const path of await readdir(logs)) expect(await readFile(join(logs, path), "utf8")).not.toContain(credential);
    expect(await readFile(join(repo.dir, "src/a.ts"), "utf8")).toBe("owner's uncommitted work\n");
  // Five read-only turns, each with its baseline on disk and ~440 ms harness git calls: about 31-33 s on Windows (30 s before PO-1).
  }, 60_000);

  windowsOnly.each(["die", "partial"])("finalizes both guards after %s, retains partial work, then requires explicit reconnect without replay", async (prompt) => {
    const { repo, office, events } = await setup();
    const opened = await office.open("scout");
    const pending = office.send("scout", prompt);
    await until(() => events.some((event) => event.type === "tool_call"));
    // A concurrent checkout violation proves both guards run even after stream death/cancellation.
    repo.write("README.md", "checkout changed during turn\n");
    if (prompt === "partial") await office.interrupt("scout");
    const result = await pending;
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("partial work is retained");
    const guard = events.find((event) => event.type === "guard")!.data as { changes: string[] };
    expect(guard.changes.some((line) => line.includes("README.md"))).toBe(true);
    expect(guard.changes.some((line) => line.includes("read-only snapshot:") && line.includes("partial.txt"))).toBe(true);
    expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("partial edit\n");
    expect(events.filter((event) => event.type === "delivery")).toHaveLength(1);
    expect(events.filter((event) => event.type === "restarted")).toHaveLength(0);
    await expect(office.send("scout", "retry")).rejects.toThrow("reconnect explicitly");
    const reopened = await office.open("scout");
    expect(reopened.cwd).not.toBe(opened.cwd);
    expect(JSON.parse((await office.send("scout", "inspect")).text).history).toEqual(["inspect"]);
    expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("partial edit\n");
  }, 30_000);

  windowsOnly("retains a successful Edit followed by provider failure and requires an explicit fresh retry without replay", async () => {
    // WSP-11: a read-only snapshot's own write is discarded, not a guard failure; the owner's change to the checkout during the turn is.
    const { office, events, deliveries } = await setup((text, repo) => { if (text === "partial-success-fail") repo.write("src/b.ts", "owner's change during the turn\n"); });
    const opened = await office.open("scout");
    const result = await office.send("scout", "partial-success-fail");
    expect(events.filter((event) => event.type === "tool_call")).toHaveLength(1);
    expect(events.find((event) => event.type === "tool_result")?.data).toMatchObject({ tool_use_id: "edit-success", is_error: false, content: "Edit completed" });
    expect(events.find((event) => event.type === "error")?.data).toMatchObject({ kind: "rate_limit" });
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("partial work is retained");
    expect(result.error?.message).toContain("read-only snapshot: wrote partial.txt");
    // W11-1, PO-8: the CLI's own kind and words survive the guard failure.
    expect(result.error?.kind).toBe("rate_limit");
    expect(result.error?.message).toContain("API Error after successful Edit: rate limit");
    expect(events.filter((event) => event.type === "guard")).toHaveLength(1);
    await expect(office.send("scout", "partial-success-fail")).rejects.toThrow("reconnect explicitly");
    expect(deliveries).toEqual(["partial-success-fail"]);
    expect(events.filter((event) => event.type === "restarted")).toHaveLength(0);
    expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("successful first edit\n");
    await office.open("scout");
    expect(JSON.parse((await office.send("scout", "inspect")).text).history).toEqual(["inspect"]);
    expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("successful first edit\n");
  }, 60_000);

  windowsOnly("keeps rate limits, context overflow, login and refusal distinct without restart or automatic retry", async () => {
    const { office, events } = await setup();
    for (const [text, kind] of [["rate", "rate_limit"], ["context", "context_overflow"], ["login", "login_needed"]]) {
      const result = await office.send("scout", text!);
      expect(result.status).toBe("failed"); expect(result.error?.kind).toBe(kind);
    }
    const refused = await office.send("scout", "refusal");
    expect(refused.refusal).toBe(true); expect(refused.error).toBeUndefined();
    const inspected = JSON.parse((await office.send("scout", "inspect")).text);
    expect(inspected.history).toEqual(["rate", "context", "login", "refusal", "inspect"]);
    expect(events.filter((event) => event.type === "restarted")).toHaveLength(0);
  }, 60_000);

  windowsOnly("passes through provider usage/cache fields and leaves missing usage unknown", async () => {
    const { office } = await setup();
    const meters = await office.send("scout", "meters");
    expect(meters.contextTokens).toBe(22);
    expect(meters.usage?.cachedInputTokens).toBe(40);
    expect(meters.usage?.raw.cache_creation).toEqual({ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20 });
    const unknown = await office.send("scout", "unknown-usage");
    expect(unknown.usage).toBeUndefined(); expect(unknown.contextTokens).toBeUndefined();
  }, 30_000);

  windowsOnly("rejects a credential inside an approval response without consuming the native owner request", async () => {
    const { office, events, responses } = await setup();
    const opened = await office.open("scout");
    const pending = office.send("scout", "approval");
    await until(() => events.some((event) => event.type === "approval"));
    const requestId = (events.find((event) => event.type === "approval")!.data as { request_id: string }).request_id;
    await expect(office.approval("scout", requestId, { behavior: "allow", note: credential.toUpperCase() })).rejects.toThrow("cannot be forwarded");
    await expect(readFile(join(opened.cwd, "approval-response.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(responses).toEqual([]);
    await office.approval("scout", requestId, { behavior: "deny", message: "Owner denied" });
    // The fake's record of the response is a snapshot write, discarded at the turn's end (WSP-11); the forwarded response and the CLI's answer show it arrived.
    expect((await pending).text).toBe("Explicit owner denied");
    expect(responses).toEqual([{ behavior: "deny", message: "Owner denied" }]);
    expect(events.find((event) => event.type === "read_violation")?.data).toMatchObject({ files: ["approval-response.json"] });
  }, 30_000);

  it("provides a five-line delivery summary while retaining the full native answer in its audit log", async () => {
    const repo = makeRepo(); repos.push(repo);
    const text = Array.from({ length: 8 }, (_, index) => `native answer line ${index + 1}`).join("\n");
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, channelFactory: (): NativeChannel => ({ async send() { return { status: "completed", text, refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} }) }); offices.push(office);
    const result = await office.send("scout", "a longer answer");
    expect(result.text).toBe(text);
    expect(result.summary).toBe(text.split("\n").slice(0, 5).join("\n"));
    await office.close();
    const logs = join(repo.dir, ".shadow", "v2", "logs");
    const records = (await Promise.all((await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")))).join("\n").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const delivered = records.find((record) => record.type === "delivery");
    expect(delivered.data.result.text).toBe(text);
    expect(delivered.data.result.summary.split("\n")).toHaveLength(5);
  }, 30_000);

  it("bounds crash supervision at three restarts and reconnects explicitly without resending", async () => {
    const repo = makeRepo(); repos.push(repo);
    const channels: { options: ChannelOptions; sent: string[] }[] = [];
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => {
      const channel = { options, sent: [] as string[] }; channels.push(channel);
      return { async send(text) { channel.sent.push(text); return { status: "completed", text, refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(office);
    await office.send("scout", "delivered once");
    for (let i = 0; i < 4; i++) {
      channels[i]!.options.onEvent({ type: "closed", data: { crash: i } });
      await until(() => i < 3 ? channels.length === i + 2 : events.some((event) => event.type === "down"));
    }
    expect(channels).toHaveLength(4);
    expect(channels.map((channel) => channel.sent)).toEqual([["delivered once"], [], [], []]);
    expect(events.filter((event) => event.type === "restarted")).toHaveLength(3);
    await expect(office.send("scout", "must not replay")).rejects.toThrow("reconnect explicitly");
    await office.open("scout"); expect(channels).toHaveLength(5);
    expect(channels[4]!.sent).toEqual([]);
  }, 30_000);

  // #124 C4, M1-AC14: a restart the post office makes launches claude with auto memory off, like the first start.
  windowsOnly("restarts a crashed claude with auto memory off in its environment and --settings, probe included", async () => {
    const inherited = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0";
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess");
    try {
      const repo = makeRepo(); repos.push(repo);
      const events: OfficeEvent[] = [];
      const office = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event),
        channelFactory: (options) => new ClaudeChannel({ ...options, command: { file: process.execPath, args: [resolve("test/fakes/claude.mjs")] } }) });
      offices.push(office);
      expect((await office.send("scout", "cutoff")).status).not.toBe("completed");
      await until(() => events.some((event) => event.type === "restarted"));
      expect((await office.send("scout", "hello")).status).toBe("completed");
      // Harness git spawns through the same function on Windows; it sets GIT_DIR, claude never does.
      const launches = spawn.mock.calls.map(([options]) => options).filter((options) => !options.env?.GIT_DIR);
      // Two starts, each a --version probe and a session.
      expect(launches).toHaveLength(4);
      expect(launches.filter((options) => options.args?.includes("--version"))).toHaveLength(2);
      for (const options of launches) {
        expect(options.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
        expect(JSON.parse(options.args![options.args!.indexOf("--settings") + 1])).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
      }
      expect(office.army()).toEqual([expect.objectContaining({ restarts: 1 })]);
    } finally {
      spawn.mockRestore();
      if (inherited === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY; else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = inherited;
    }
  }, 30_000);

  it("marks a refused start down and never restarts it (#111 C3)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const channels: ChannelOptions[] = [];
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => {
      channels.push(options);
      return { async send(text) { return { status: "completed", text, refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(office);
    await office.open("scout");
    channels[0]!.onEvent({ type: "error", data: { kind: "other", message: "claude 2.1.276 is older than 2.1.277; update claude" } });
    channels[0]!.onEvent({ type: "closed", data: { refusedStart: true, containmentStopped: true } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(channels).toHaveLength(1);
    expect(events.filter((event) => event.type === "restarted")).toHaveLength(0);
    expect(events.find((event) => event.type === "down")?.data).toMatchObject({ reason: expect.stringContaining("refused to start") });
    expect(office.army()).toEqual([expect.objectContaining({ state: "down", restarts: 0 })]);
    await expect(office.send("scout", "not retried")).rejects.toThrow("reconnect explicitly");
  }, 30_000);

  it("keeps a soldier down, never restarted, when its containment fails to start (#111 C12, PO-1, PO-15)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const versionOutput = new PassThrough();
    versionOutput.end("2.1.295 (Claude Code)" + String.fromCharCode(10));
    // Harness git (GIT_DIR set) spawns for real; claude's probe answers, then its session's containment fails.
    const real = managedProcesses.spawnManagedProcess;
    const claude: Array<() => Promise<managedProcesses.ManagedProcess>> = [
      async () => ({ pid: 3, stdin: new PassThrough(), stdout: versionOutput, stderr: new PassThrough(), exited: Promise.resolve({ code: 0, signal: null }), close: async () => {}, droppedPath: [] }),
      async () => { throw Object.assign(new Error("Windows supervisor did not launch within 15 seconds"), { containmentFailed: true }); },
    ];
    let launched = 0;
    const spawn = vi.spyOn(managedProcesses, "spawnManagedProcess").mockImplementation((options) =>
      options.env?.GIT_DIR ? real(options) : (claude[launched++] ?? (() => real(options)))());
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event),
      channelFactory: (options) => new ClaudeChannel({ ...options, command: { file: process.execPath } }) });
    try {
      expect((await office.send("scout", "hello")).error?.kind).toBe("transport");
      await until(() => events.some((event) => event.type === "down"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(launched).toBe(2);
      expect(events.filter((event) => event.type === "restarted")).toHaveLength(0);
      expect(events.find((event) => event.type === "down")?.data).toMatchObject({ reason: expect.stringContaining("could not be confirmed stopped") });
      expect(office.army()).toEqual([expect.objectContaining({ state: "down", restarts: 0 })]);
    } finally { spawn.mockRestore(); await office.close().catch(() => {}); }
  }, 30_000);

  it("gives the owner a notice, not an error, when the CLI retries (#111 C5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const channels: ChannelOptions[] = [];
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => {
      channels.push(options);
      return { async send(text) { options.onEvent({ type: "retry", data: { attempt: 2, maxRetries: 10, retryDelayMs: 1200, errorStatus: 529, error: "overloaded" } }); return { status: "completed", text, refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(office);
    expect((await office.send("scout", "hello")).status).toBe("completed");
    expect(events.find((event) => event.type === "notice")).toEqual({ soldier: "scout", type: "notice", data: { kind: "retry", message: "scout: claude is retrying (attempt 2 of 10, in 1.2 s; 529 overloaded)" } });
    expect(events.filter((event) => event.type === "error" || event.type === "down")).toHaveLength(0);
  }, 30_000);

  it("blocks restart and owner reconnect when native descendant termination is uncertain", async () => {
    const repo = makeRepo(); repos.push(repo);
    const channels: ChannelOptions[] = [];
    const sent: string[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, channelFactory: (options): NativeChannel => {
      channels.push(options);
      return { async send(text) { sent.push(text); return { status: "completed", text, refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
    } });
    try {
      await office.open("scout");
      channels[0]!.onEvent({ type: "closed", data: { containmentStopped: false } });
      expect(office.army()).toEqual([expect.objectContaining({ state: "down", restarts: 0 })]);
      await expect(office.send("scout", "do not duplicate unknown children")).rejects.toThrow("reconnect explicitly");
      await expect(office.open("scout")).rejects.toThrow("not confirmed stopped");
      await expect(office.closeSession("scout")).rejects.toThrow("not confirmed stopped");
      expect(channels).toHaveLength(1);
      expect(sent).toEqual([]);
      // Failed close preserves the down session and cannot turn a subsequent open into a new launch.
      await expect(office.open("scout")).rejects.toThrow("not confirmed stopped");
      await expect(office.close()).rejects.toBeInstanceOf(AggregateError);
      expect(channels).toHaveLength(1);
    } finally { await office.close().catch(() => {}); }
  }, 30_000);

  it("reports a launcher refused before spawn as its own reason, never as unconfirmed descendants (review 183 C1)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const refusal = await checkLauncherSum("c".repeat(64), async () => ({ cause: "changed", file: "x" })).catch((error: Error) => error);
    // The words the Claude channel carries on its closed event when the driver refuses before any process starts.
    const reason = { kind: "transport", message: `Claude process containment failed to start: ${(refusal as Error).message}` };
    const channels: ChannelOptions[] = [], events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event), channelFactory: (options): NativeChannel => {
      channels.push(options);
      return { async send(text) { options.onEvent({ type: "closed", data: { containmentStopped: false, reason } }); return { status: "completed", text, refusal: false }; },
        async interrupt() {}, async respondApproval() {}, async close() {} };
    } }); offices.push(office);
    const result = await office.send("scout", "hello");
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/restart Shadow Army/);
    expect(result.error?.message).not.toMatch(/may still be running/);
    const down = events.find((event) => event.type === "down")?.data as { reason: string };
    expect(down.reason).toMatch(/no process started.*restart Shadow Army/);
    // Still a containment failure: down, never restarted by itself, and a send needs the owner's reconnect.
    expect(office.army()).toEqual([expect.objectContaining({ state: "down", restarts: 0 })]);
    await expect(office.send("scout", "again")).rejects.toThrow("reconnect explicitly");
    expect(channels).toHaveLength(1);
    // Nothing started, so the owner's reconnect and close are not held on descendants.
    await office.open("scout");
    expect(channels).toHaveLength(2);
    await expect(office.closeSession("scout")).resolves.toBeUndefined();
  }, 30_000);

  it.each(["explicit session close", "office shutdown", "guard failure"])("preserves uncertain containment during %s and never duplicates the native session", async (boundary) => {
    const repo = makeRepo(); repos.push(repo);
    const channels: ChannelOptions[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, channelFactory: (options): NativeChannel => {
      channels.push(options);
      return {
        // WSP-11: a snapshot write alone is a reported, discarded read-violation; only a change in the owner's folder fails the guard and keeps the partial work.
        async send() { await writeFile(join(options.cwd, "partial.txt"), "retained partial\n"); await writeFile(join(repo.dir, "stray.txt"), "owner folder change\n"); return { status: "completed", text: "edit completed", refusal: false }; },
        async interrupt() {}, async respondApproval() {},
        async close() { options.onEvent({ type: "closed", data: { containmentStopped: false } }); },
      };
    } });
    try {
      const opened = await office.open("scout");
      if (boundary === "office shutdown") {
        await expect(office.close()).rejects.toBeInstanceOf(AggregateError);
      } else {
        if (boundary === "explicit session close") await expect(office.closeSession("scout")).rejects.toThrow("not confirmed stopped");
        else {
          expect((await office.send("scout", "edit")).status).toBe("failed");
          expect(await readFile(join(opened.cwd, "partial.txt"), "utf8")).toBe("retained partial\n");
        }
        expect(office.army()).toEqual([expect.objectContaining({ state: "down", restarts: 0 })]);
        await expect(office.open("scout")).rejects.toThrow("not confirmed stopped");
        await expect(office.send("scout", "retry")).rejects.toThrow("reconnect explicitly");
        await expect(office.closeSession("scout")).rejects.toThrow("not confirmed stopped");
        await expect(office.open("scout")).rejects.toThrow("not confirmed stopped");
        await expect(office.close()).rejects.toBeInstanceOf(AggregateError);
      }
      expect(channels).toHaveLength(1);
    } finally { await office.close().catch(() => {}); }
  }, 30_000);

  it("closes a session whose snapshot is still being prepared", async () => {
    const { office } = await setup();
    const opening = office.open("scout");
    const closing = office.closeSession("scout");
    await Promise.allSettled([opening, closing]);
    expect(office.army()).toEqual([expect.objectContaining({ state: "closed" })]);
  }, 30_000);

  it("closes the office while snapshot preparation is pending without starting a child", async () => {
    const repo = makeRepo(); repos.push(repo);
    let starts = 0;
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, channelFactory: (options) => { starts++; return factory(options); } }); offices.push(office);
    const opening = office.open("scout");
    const outcome = opening.then(() => "opened", () => "closed");
    await office.close();
    expect(await outcome).toBe("closed"); expect(starts).toBe(0);
    await expect(office.open("scout")).rejects.toThrow("closed");
  }, 30_000);

  windowsOnly.each(["model", "system instructions"])("preserves a native reported cache hit after changing only %s in a fresh session", async (changed) => {
    const repo = makeRepo(); repos.push(repo);
    const custom = makeRoster({ scout: { cli: "claude", model: "first-model", roles: ["review"], write: false } });
    custom.rules.all = "FIRST SYSTEM INSTRUCTION";
    const settings: ChannelOptions[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: custom, channelFactory: (options) => {
      settings.push(options);
      expect(JSON.stringify(options)).not.toContain(credential);
      expect(JSON.stringify(process.env)).not.toContain(credential);
      return factory(options);
    } }); offices.push(office);
    const first = await office.send("scout", "inspect");
    await office.closeSession("scout");
    if (changed === "model") custom.soldiers.get("scout")!.model = "second-model";
    else custom.rules.all = "SECOND SYSTEM INSTRUCTION";
    const second = await office.send("scout", "inspect");
    expect(settings[0]!.model).toBe("first-model"); expect(settings[1]!.model).toBe(changed === "model" ? "second-model" : "first-model");
    expect(settings[0]!.instructions).toContain("FIRST SYSTEM INSTRUCTION");
    expect(settings[1]!.instructions).toContain(changed === "system instructions" ? "SECOND SYSTEM INSTRUCTION" : "FIRST SYSTEM INSTRUCTION");
    expect(JSON.parse(first.text).pid).not.toBe(JSON.parse(second.text).pid);
    expect(JSON.parse(second.text).history).toEqual(["inspect"]);
    // Cache accounting belongs to the provider and is preserved even across changed settings.
    expect(second.usage?.raw.cache_read_input_tokens).toBe(40);
  }, 30_000);

  it("rejects non-Claude soldiers before routing or cross-model tool/error translation can occur", async () => {
    const repo = makeRepo(); repos.push(repo);
    let starts = 0;
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster: makeRoster({ other: { cli: "codex", model: "fake", roles: ["review"] } }), channelFactory: (options) => { starts++; return factory(options); } }); offices.push(office);
    await expect(office.open("other")).rejects.toThrow("not implemented in M1"); expect(starts).toBe(0);
  });
});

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

describe("the session log on the office's real path (Codex review 7 on #116)", () => {
  const records = async (dir: string, session: string): Promise<Array<Record<string, unknown>>> =>
    (await readFile(join(dir, ".shadow", "v2", "logs", `${session}.jsonl`), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const quiet = (send: NativeChannel["send"]): NativeChannel => ({ send, async interrupt() {}, async respondApproval() {}, async close() {} });
  /** Puts a folder where the session's log file belongs, once its queued `opened` record is in, so every later append fails. */
  const breakLog = async (path: string): Promise<void> => {
    await until(async () => (await readFile(path, "utf8").catch(() => "")).includes('"opened"'));
    await rm(path, { force: true });
    await mkdir(path, { recursive: true });
  };

  // A real native process: session containment is Windows-only in M1a (D-34), as for the other fake-CLI tests.
  windowsOnly("logs streamed text and thinking as whole blocks, so a credential split across deltas from a fake CLI is redacted (C1, M1-AC2)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const fakeDir = await mkdtemp(join(tmpdir(), "shadow-split-fake-"));
    const fake = join(fakeDir, "split-claude.mjs");
    const [a, b, c] = [credential.slice(0, 20), credential.slice(20, 44), credential.slice(44)];
    await writeFile(fake, `import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { process.stdout.write("2.1.295 (Claude Code)\\n"); process.exit(0); }
const emit = (frame) => process.stdout.write(JSON.stringify({ session_id: "split", ...frame }) + "\\n");
const delta = (delta) => emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta } });
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") { emit({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } }); emit({ type: "system", subtype: "init", model: "fake-claude", permissionMode: "plan" }); continue; }
  for (const part of ["think ${a}", "${b}", "${c} done"]) delta({ type: "thinking_delta", thinking: part });
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop" } });
  for (const part of ["key ${a}", "${b}", "${c} end"]) delta({ type: "text_delta", text: part });
  emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "key ${credential} end" }], usage: { input_tokens: 1 } } });
  emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: frame.uuid, result: "key ${credential} end", terminal_reason: "completed", stop_reason: "end_turn" });
}
`);
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster,
      channelFactory: (options) => new ClaudeChannel({ ...options, interruptTimeoutMs: 500, command: { file: process.execPath, args: [fake] } }) });
    offices.push(office);
    try {
      const opened = await office.open("scout");
      expect((await office.send("scout", "split it")).status).toBe("completed");
      await office.close();
      const file = await readFile(join(repo.dir, ".shadow", "v2", "logs", `${opened.session}.jsonl`), "utf8");
      for (const part of [a, b, c]) expect(file).not.toContain(part);
      const logged = await records(repo.dir, opened.session);
      expect(logged).toContainEqual(expect.objectContaining({ soldier: "scout", type: "thinking", text: "think [redacted] done" }));
      expect(logged).toContainEqual(expect.objectContaining({ soldier: "scout", type: "text", text: "key [redacted] end" }));
      expect(logged.findIndex((record) => record.type === "text")).toBeLessThan(logged.findIndex((record) => record.type === "turn_end"));
    } finally {
      await rm(fakeDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses to send when the turn's opening record cannot be written, with one reason, and the soldier never gets it (C2, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const delivered: string[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster,
      channelFactory: () => quiet(async (text) => { delivered.push(text); return { status: "completed", text: "ok", refusal: false }; }) });
    offices.push(office);
    const opened = await office.open("scout");
    await breakLog(join(repo.dir, ".shadow", "v2", "logs", `${opened.session}.jsonl`));
    await expect(office.send("scout", "do it")).rejects.toThrow(/^message not sent: the session log could not record the turn/);
    expect(delivered).toEqual([]);
  }, 30_000);

  it("keeps the log_failed event, marked refused, when the opening write stops the send; no duplicate transcript line (C13, C15, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async () => ({ status: "completed", text: "ok", refusal: false })) });
    offices.push(office);
    const opened = await office.open("scout");
    await breakLog(join(repo.dir, ".shadow", "v2", "logs", `${opened.session}.jsonl`));
    await expect(office.send("scout", "do it")).rejects.toThrow(/^message not sent/);
    const failed = events.filter((event) => event.type === "log_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).toMatchObject({ log: opened.session, refused: true, reason: expect.stringContaining("the send was refused") });
    await office.close();
    expect((await records(repo.dir, "post-office")).filter((record) => record.type === "log_failed")).toEqual([]);
  }, 30_000);

  it("marks the one gap event refused when the opened write fails first and the send's opening write fails in the same gap (C19, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const delivered: string[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async (text) => { delivered.push(text); return { status: "completed", text: "ok", refusal: false }; }) });
    offices.push(office);
    // A file where the logs folder belongs: every append fails, from the `opened` record on.
    await breakLogs(office, join(repo.dir, ".shadow", "v2", "logs"));
    await office.open("scout");
    await expect(office.send("scout", "do it")).rejects.toThrow(/^message not sent/);
    expect(delivered).toEqual([]);
    const failed = sessionLogFailures(events);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).toMatchObject({ refused: true });
  }, 30_000);

  it("still reports an opened-record gap no send claimed, unmarked, when the office closes (C19, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async () => ({ status: "completed", text: "ok", refusal: false })) });
    offices.push(office);
    await breakLogs(office, join(repo.dir, ".shadow", "v2", "logs"));
    await office.open("scout");
    await office.close();
    // C32: the office's own log is broken too, so its first ordinary line lost (the close record) gets its own notice.
    const failed = events.filter((event) => event.type === "log_failed" && (event.data as { log: string }).log !== "post-office");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).not.toHaveProperty("refused");
  }, 30_000);

  it("reports a standalone open's failed opened record after its retry while idle, and a later refused send apart (C26, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async () => ({ status: "completed", text: "ok", refusal: false })) });
    offices.push(office);
    await breakLogs(office, join(repo.dir, ".shadow", "v2", "logs"));
    await office.open("scout");
    // No send, no other record, no close: the notice still comes, once the retry has failed.
    await until(() => sessionLogFailures(events).length > 0);
    expect((office.army() as Array<{ key: string; state: string }>).find((soldier) => soldier.key === "scout")?.state).toBe("idle");
    // A later send refused in that same, already reported gap still gets its one refused line.
    await expect(office.send("scout", "do it")).rejects.toThrow(/^message not sent/);
    await office.close();
    // C32: the office's own log is broken the same way, and its first ordinary line lost after the unreported notice's gap gets its notice too.
    const failed = events.filter((event) => event.type === "log_failed" && (event.data as { log: string }).log !== "post-office");
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatchObject({ soldier: "scout" });
    expect(failed[0]!.data).not.toHaveProperty("refused");
    expect(failed[1]!.data).toMatchObject({ refused: true });
    expect(events.filter((event) => event.type === "log_failed" && (event.data as { log: string }).log === "post-office")).toHaveLength(1);
  }, 30_000);

  it("reports an ordinary line lost while the opening is written as an unmarked gap, and delivers the send (C30, PO-5, M1-AC4)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const delivered: string[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async (text) => { delivered.push(text); return { status: "completed", text: "ok", refusal: false }; }) });
    offices.push(office);
    const opened = await office.open("scout");
    type Logs = { append: (path: string, text: string) => Promise<void>; write: (name: string, data: unknown) => Promise<unknown> };
    const internals = office as unknown as { logs: Logs; openingWrites: Set<string> };
    const append = internals.logs.append;
    // A background result lost to a full disk on both tries, while the send's opening is under way.
    internals.logs.append = async (path, text) => {
      if (!text.includes("background done")) return append(path, text);
      await until(() => internals.openingWrites.has(opened.session));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    const sending = office.send("scout", "do it");
    void internals.logs.write(opened.session, { soldier: "scout", type: "result", data: { text: "background done" } });
    expect((await sending).status).toBe("completed");
    expect(delivered).toEqual(["do it"]);
    await office.close();
    const failed = events.filter((event) => event.type === "log_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).not.toHaveProperty("refused");
    expect((await records(repo.dir, "post-office")).filter((record) => record.type === "log_failed")).toHaveLength(1);
  }, 30_000);

  it("reports an ordinary office line lost while a soldier's notice is queued behind it, apart from that notice (C32, PO-5, M1-AC4)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async () => ({ status: "completed", text: "ok", refusal: false })) });
    offices.push(office);
    const { session } = await office.open("scout");
    type Logs = { append: (path: string, text: string) => Promise<void>; write: (name: string, data: unknown) => Promise<unknown> };
    const internals = office as unknown as { logs: Logs };
    const append = internals.logs.append;
    internals.logs.append = async (path, text) => {
      if (text.includes("soldier line")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      // The office's own ordinary line fails on both tries, only once the soldier's notice is queued behind it.
      if (text.includes("command_refused")) { await until(() => events.some((event) => event.type === "log_failed")); throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); }
      return append(path, text);
    };
    void internals.logs.write("post-office", { soldier: "scout", type: "command_refused", data: { reason: "office line" } });
    void internals.logs.write(session, { soldier: "scout", type: "note", data: { text: "soldier line" } });
    await until(() => events.filter((event) => event.type === "log_failed").length === 2);
    expect(events.filter((event) => event.type === "log_failed").map((event) => (event.data as { log: string }).log).sort()).toEqual(["post-office", session].sort());
    // The office's next line writes the soldier's notice after one gap line that counts the lost record.
    internals.logs.append = append;
    await office.close();
    const written = await records(repo.dir, "post-office");
    expect(written.filter((record) => record.type === "log-gap")).toMatchObject([{ lost: 1 }]);
    expect(written.filter((record) => record.type === "log_failed")).toHaveLength(1);
  }, 30_000);

  it("reports an opened-record gap with its soldier when its session closes during the retry, the office still up (C20, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async () => ({ status: "completed", text: "ok", refusal: false })) });
    offices.push(office);
    await breakLogs(office, join(repo.dir, ".shadow", "v2", "logs"));
    await office.open("scout");
    // No await between: the close starts while the `opened` record's first try or its 100 ms retry is pending.
    await office.closeSession("scout");
    const failed = sessionLogFailures(events);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ soldier: "scout" });
    expect(failed[0]!.data).not.toHaveProperty("refused");
  }, 30_000);

  it("reports a recovered opened-record gap unmarked and the send's own refused gap apart (C22, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const delivered: string[] = [];
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: () => quiet(async (text) => { delivered.push(text); return { status: "completed", text: "ok", refusal: false }; }) });
    offices.push(office);
    const logsDir = join(repo.dir, ".shadow", "v2", "logs");
    await breakLogs(office, logsDir);
    const { session } = await office.open("scout");
    // C26: no send reserved the session, so its opening gap is reported once its retry fails.
    await until(() => sessionLogFailures(events).length > 0);
    // The folder comes back and one session line goes in: the opening gap is over.
    await rm(logsDir, { force: true });
    await mkdir(logsDir, { recursive: true }); // a queued office-log write may have made it already
    expect((await (office as unknown as { logs: { write: (name: string, data: unknown) => Promise<{ written: boolean }> } }).logs.write(session, { type: "note" })).written).toBe(true);
    // Then the send's own opening row cannot be flushed: a new gap, which refuses the send.
    const probe = await fsPromises.open(join(logsDir, "probe"), "w");
    const sync = vi.spyOn(Object.getPrototypeOf(probe) as { sync: () => Promise<void> }, "sync").mockRejectedValue(new Error("EIO: flush failed"));
    await probe.close();
    try {
      await expect(office.send("scout", "do it")).rejects.toThrow(/^message not sent/);
    } finally { sync.mockRestore(); }
    expect(delivered).toEqual([]);
    const failed = sessionLogFailures(events).map((event) => event.data as Record<string, unknown>);
    expect(failed).toHaveLength(2);
    expect(failed[0]).not.toHaveProperty("refused");
    expect(failed[1]).toMatchObject({ refused: true });
  }, 30_000);

  it("flushes each streamed block at its own stop, so interleaved streams are not mixed (C14, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    let emit: ChannelOptions["onEvent"] = () => {};
    const raw = (frame: Record<string, unknown>): void => emit({ type: "raw", data: { session_id: "c14", ...frame } });
    const stream = (parent: string | null, index: number, event: Record<string, unknown>): void => raw({ type: "stream_event", parent_tool_use_id: parent, event: { index, ...event } });
    const delta = (parent: string | null, index: number, kind: "text" | "thinking", text: string): void => {
      stream(parent, index, { type: "content_block_delta", delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text } });
      emit({ type: kind, data: text });
    };
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster,
      channelFactory: (options) => { emit = options.onEvent; return quiet(async () => {
        delta(null, 0, "text", "main one ");
        delta("sub", 0, "text", "sub one ");
        stream("sub", 0, { type: "content_block_stop" });
        delta(null, 0, "text", "main two");
        stream(null, 0, { type: "content_block_stop" });
        return { status: "completed", text: "x", refusal: false };
      }); } });
    offices.push(office);
    const opened = await office.open("scout");
    await office.send("scout", "go");
    await office.close();
    const texts = (await records(repo.dir, opened.session)).filter((record) => record.type === "text").map((record) => record.text);
    expect(texts).toEqual(["sub one ", "main one main two"]);
  }, 30_000);

  it("reports a log that fails mid-turn once in the event stream and the office log, and the turn carries on (C3, M1-AC4)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    let path = "";
    let emit: ChannelOptions["onEvent"] = () => {};
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: (options) => { emit = options.onEvent; return quiet(async () => {
        // The turn's opening record is in; the log breaks mid-turn.
        await rm(path, { force: true });
        await mkdir(path, { recursive: true });
        for (let n = 0; n < 3; n++) emit({ type: "tool_result", data: { n } });
        return { status: "completed", text: "done", refusal: false };
      }); } });
    offices.push(office);
    const opened = await office.open("scout");
    path = join(repo.dir, ".shadow", "v2", "logs", `${opened.session}.jsonl`);
    const result = await office.send("scout", "work");
    expect(result.status).toBe("completed");
    const notices = events.filter((event) => event.type === "log_failed");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ soldier: "scout", data: { log: opened.session } });
    await office.close();
    expect((await records(repo.dir, "post-office")).filter((record) => record.type === "log_failed")).toHaveLength(1);
  }, 30_000);

  it("logs a tool call's input whole and marked unfinished when the stream ends before the call arrives, and not twice when it does (C10, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const [a, b] = [credential.slice(0, 30), credential.slice(30)];
    let emit: ChannelOptions["onEvent"] = () => {};
    const raw = (frame: Record<string, unknown>): void => emit({ type: "raw", data: { session_id: "c10", parent_tool_use_id: null, ...frame } });
    const call = (id: string, parts: string[]): void => {
      raw({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name: "Write", input: {} } } });
      for (const part of parts) raw({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: part } } });
    };
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster,
      channelFactory: (options) => { emit = options.onEvent; return quiet(async () => {
        call("toolu_done", ['{"content":"', "fine", '"}']);
        raw({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_done", name: "Write", input: { content: "fine" } }] } });
        call("toolu_cut", ['{"content":"key ', a, b, " end"]);
        return { status: "interrupted", text: "", refusal: false };
      }); } });
    offices.push(office);
    const opened = await office.open("scout");
    await office.send("scout", "write it");
    await office.close();
    const file = await readFile(join(repo.dir, ".shadow", "v2", "logs", `${opened.session}.jsonl`), "utf8");
    for (const part of [a, b]) expect(file).not.toContain(part);
    const inputs = (await records(repo.dir, opened.session)).filter((record) => record.type === "tool_input");
    expect(inputs).toEqual([expect.objectContaining({ soldier: "scout", unfinished: true, id: "toolu_cut", name: "Write", input: '{"content":"key [redacted] end' })]);
  }, 30_000);

  it("writes one log_failed line per failure: one when the session and office logs fail together, two for two failures (M1-AC4, PO-5)", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const logs = join(repo.dir, ".shadow", "v2", "logs");
    const notices = (): OfficeEvent[] => events.filter((event) => event.type === "log_failed");
    const swap = async (path: string, broken: boolean): Promise<void> => {
      await rm(path, { recursive: true, force: true });
      if (broken) await mkdir(path, { recursive: true });
    };
    let session = "";
    let both = true;
    let emit: ChannelOptions["onEvent"] = () => {};
    const office = await PostOffice.create({ cwd: repo.dir, credential, roster, onEvent: (event) => events.push(event),
      channelFactory: (options) => { emit = options.onEvent; return quiet(async () => {
        const seen = notices().length;
        await swap(join(logs, `${session}.jsonl`), true);
        if (both) await swap(join(logs, "post-office.jsonl"), true);
        emit({ type: "tool_result", data: { n: 1 } });
        await until(async () => notices().length > seen);
        // Long enough for the office log's own failure, had it sent a second notice.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await swap(join(logs, `${session}.jsonl`), false);
        if (both) await swap(join(logs, "post-office.jsonl"), false);
        return { status: "completed", text: "done", refusal: false };
      }); } });
    offices.push(office);
    session = (await office.open("scout")).session;
    await office.send("scout", "one failure, both logs");
    expect(notices()).toHaveLength(1);
    both = false;
    await office.send("scout", "second failure");
    expect(notices()).toHaveLength(2);
    await office.close();
    expect((await records(repo.dir, "post-office")).filter((record) => record.type === "log_failed")).toHaveLength(1);
  }, 30_000);
});

describe("shadow names and the size refusal through the office (ARM-3, SI-3; Codex review 8 C1, C3)", () => {
  const started: ChannelOptions[] = [];
  const stub = (options: ChannelOptions): NativeChannel => {
    started.push(options);
    return { async send() { return { status: "completed", text: "ok", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
  };
  afterEach(() => { started.length = 0; });
  // A stale monarch block on purpose (C2): the office loads this folder through the v2 loader.
  const delegate = "---\nmonarch:\n  default: ghost\nsoldiers:\n  scout:\n    roles: [review]\n    write: false\n  tank:\n    roles: [build]\n---\nguide\n";
  function folder(shadowNames: Record<string, string> = {}) {
    const soldier = (key: string, model: string) => ({ cli: "claude", model, ...(shadowNames[key] ? { shadowName: shadowNames[key] } : {}) });
    const repo = makeRepo({ "README.md": "x\n", "src/a.ts": "a\n", "shadow.config.json": JSON.stringify({ soldiers: { scout: soldier("scout", "m1"), tank: soldier("tank", "m2") } }), "orchestratorDelegate.md": delegate, "agent.md": "" });
    repos.push(repo);
    return repo;
  }
  const create = async (options: Omit<Parameters<typeof PostOffice.create>[0], "credential">) => {
    const office = await PostOffice.create({ credential, channelFactory: stub, ...options });
    offices.push(office);
    return office;
  };

  it("shows a configured shadow name in army and in the standing instructions of every soldier", async () => {
    const repo = folder({ scout: "Ember" });
    const office = await create({ cwd: repo.dir });
    const army = office.army() as Array<{ key: string; name: string }>;
    expect(army.map((s) => [s.key, s.name])).toEqual([["scout", "Ember"], ["tank", "tank"]]);
    await office.open("tank");
    expect(started[0]!.instructions).toContain("You are tank (tank), model m2");
    expect(started[0]!.instructions).toContain("- Ember (scout): m1");
    await office.open("scout");
    expect(started[1]!.instructions).toContain("You are Ember (scout), model m1");
    expect(started[1]!.instructions).not.toContain("You are scout");
  });

  it("refuses startup when two names clash in any case, or a name is another soldier's key", async () => {
    await expect(PostOffice.create({ cwd: folder({ scout: "Same", tank: "SAME" }).dir, credential, channelFactory: stub })).rejects.toThrow(/taken by both "scout" and "tank"|taken by both "tank" and "scout"/);
    await expect(PostOffice.create({ cwd: folder({ scout: "TANK" }).dir, credential, channelFactory: stub })).rejects.toThrow(/key of soldier "tank"/);
  });

  it("takes the names of a supplied roster from `names`, and refuses a clash there too", async () => {
    const repo = folder();
    const supplied = makeRoster({ a: { cli: "claude", model: "m", roles: ["review"] }, b: { cli: "claude", model: "m", roles: ["review"] } });
    const office = await create({ cwd: repo.dir, roster: supplied, names: new Map([["a", "Ash"], ["b", "Bay"]]) });
    expect((office.army() as Array<{ name: string }>).map((s) => s.name)).toEqual(["Ash", "Bay"]);
    await expect(PostOffice.create({ cwd: repo.dir, credential, roster: supplied, names: new Map([["a", "Ash"], ["b", "ASH"]]) })).rejects.toThrow();
  });

  describe("SI-3 at the 1,500-token limit", () => {
    const make = (n: number) => makeRoster({ tank: { cli: "claude", model: "m", roles: ["build"], write: true } }, undefined, { all: "x".repeat(n), perSoldier: new Map() });
    // Each x is one byte and three bytes are one token. The write session has no read-only sentence, so size it that way.
    const base = estimateInstructionTokens(buildStandingInstructions(make(0), make(0).soldiers.get("tank")!, { readOnly: false }));
    const pad = (MAX_INSTRUCTION_TOKENS - 1 - base) * 3;

    it("refuses before any workspace or lease exists, logs the count and section, and opens one token lower", async () => {
      const repo = folder();
      const events: OfficeEvent[] = [];
      const office = await create({ cwd: repo.dir, roster: make(pad + 3), onEvent: (event) => events.push(event) });
      await expect(office.open("tank", { claims: ["src/**"] })).rejects.toThrow(/estimate 1500 tokens.*"## tank" section of agent\.md/);
      expect(started).toHaveLength(0);
      expect(repo.git("worktree", "list").split(/\r?\n/)).toHaveLength(1);
      expect(await new Locks(join(repo.dir, ".shadow")).list()).toEqual([]);
      expect(events.filter((event) => event.type === "refused")).toHaveLength(1);
      await office.close();
      const logs = join(repo.dir, ".shadow", "v2", "logs");
      const text = (await Promise.all((await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")))).join("\n");
      const refused = text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).find((record) => record.type === "refused");
      expect(refused.soldier).toBe("tank");
      expect(refused.data).toMatchObject({ estimate: 1500, limit: 1500, section: "## tank" });
      expect(refused.data.message).toContain("estimate 1500 tokens");

      const ok = await create({ cwd: repo.dir, roster: make(pad) });
      const opened = await ok.open("tank", { claims: ["src/**"] });
      expect(opened.branch).toMatch(/^shadow\//);
      expect(started).toHaveLength(1);
      expect(started[0]!.instructions).toBeDefined();
    });

    it("refuses a read-only open too, starting nothing", async () => {
      const repo = folder();
      const office = await create({ cwd: repo.dir, roster: make(pad + 6) });
      await expect(office.open("tank")).rejects.toThrow(/must be below 1500/);
      expect(started).toHaveLength(0);
    });
  });
});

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
});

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
      return { ...idle(options), guardian: { pid: 600, startTime: 6 }, list: async () => listings.shift()! };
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
    await run.result;
    expect(held("background_work").slice(1, 3)).toEqual([{ tasks: ["t1"], processes: [{ pid: 701, startTime: 2 }] }, { tasks: ["t1"], processes: [{ pid: 700, startTime: 9 }] }]);
    expect(await treeLines(made.root, opened.session)).toEqual(expect.arrayContaining([{ kind: "process", pid: 701, startTime: 2 }, { kind: "process", pid: 700, startTime: 9 }]));
    expect(held("background_work").at(-1)).toEqual({ ended: true, joined: [{ pid: 701, startTime: 2 }, { pid: 700, startTime: 9 }] });
    // A notification before its start (out of order) never opens a task.
    task("task_notification", "t3");
    expect((await made.send("scout", "run t3")).status).toBe("completed");
    expect(held("background_work")).toHaveLength(4);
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
    expect(held("background_work")[2]).toEqual({ tasks: ["t1"], processes: [{ pid: 701, startTime: 2, creationTime: "11" }] });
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
