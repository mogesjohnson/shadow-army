import { readFile, readdir } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { canonicalPath } from "../workspace/git.js";
import { windowsOnly } from "./windowsOnly.testutil.js";
import { OfficeClient } from "./client.js";
import type { OfficeEvent } from "./postOffice.js";
import type { TurnResult } from "./channel.js";
import { credential, until } from "./fixture-main.testutil.js";

// WSP-11: the helpers inherit a suite-owned snapshot root, removed after the fixtures, never the caller's default one.
const snapshots = mkdtempSync(join(homedir(), ".sa-test-client-snapshots-"));
process.env.SHADOW_ARMY_SNAPSHOTS = snapshots;
afterAll(() => rmSync(snapshots, { recursive: true, force: true, maxRetries: 3 }));
const clients: OfficeClient[] = [];
const repos: ReturnType<typeof makeRepo>[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const runtimeArgs = ["--import", new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href, fileURLToPath(new URL("./fixture-main.testutil.ts", import.meta.url))];
function launch(cwd: string, extra: string[] = []) {
  const child = spawn(process.execPath, [...runtimeArgs, "--cwd", cwd, ...extra], { cwd, windowsHide: true, stdio: "pipe" }); children.push(child);
  let diagnostic = "";
  child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
  const events: OfficeEvent[] = [];
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) { events.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); }
  });
  const exited = new Promise<number | null>((done) => child.once("exit", done));
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  return { child, events, exited, closed, diagnostic: () => diagnostic };
}
async function request<T>(url: string, action: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${url}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify(action) });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: T }).result;
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>((done) => child.once("close", done));
  }
  repos.splice(0).forEach((repo) => repo.cleanup());
});
// A stand-in post office that holds every reply's headers back, as the real one does until a turn ends.
const slowOffice = `
const http = require("node:http");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const action = JSON.parse(body).action;
    const delay = action === "send" ? 1200 : 0;
    setTimeout(() => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ result: { action } })); if (action === "shutdown") process.exit(0); }, delay);
  });
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ type: "ready", data: { url: "http://127.0.0.1:" + server.address().port } })));
process.stdin.resume();
`;
describe("W11-4 long sends", () => {
  it("sends over node:http, not global fetch whose headers timeout is 300 s, and waits for a late reply", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const client = new OfficeClient({ cwd: process.cwd(), command: { file: process.execPath, args: ["-e", slowOffice, "--"] } }); clients.push(client);
      const started = Date.now();
      expect(await client.request<{ action: string }>({ action: "send" })).toEqual({ action: "send" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  }, 15_000);
});
describe("M1 caller subprocess contract", () => {
  windowsOnly("resolves a relative repository folder once before spawning the helper", async () => {
    const repo = makeRepo(); repos.push(repo);
    const client = new OfficeClient({ cwd: relative(process.cwd(), repo.dir), command: { file: process.execPath, args: runtimeArgs } }); clients.push(client);
    const opened = await client.request<{ cwd: string }>({ action: "open", soldier: "scout" });
    // WSP-11: the read-only snapshot lives outside the folder, at <root>/<folder name>-<army mark>/session-<id>.
    expect(relative(canonicalPath(repo.dir), canonicalPath(opened.cwd))).toMatch(/^\.\.[\\/]/); expect(opened.cwd).toMatch(/[\\/][^\\/]+-[0-9a-f]{12}[\\/]session-[0-9a-f-]+$/);
    // The suite's own root, never the caller's default one.
    expect(relative(canonicalPath(snapshots), canonicalPath(opened.cwd))).toMatch(/^[^.][^\\/]*-[0-9a-f]{12}[\\/]session-[0-9a-f-]+$/);
    expect((await client.request<TurnResult>({ action: "send", soldier: "scout", text: "inspect" })).status).toBe("completed");
  }, 30_000);
  windowsOnly("bootstraps on stdin, reuses the native process and authenticated shutdown closes active children, reporting their read-only writes", async () => {
    const repo = makeRepo(); repos.push(repo);
    const events: OfficeEvent[] = [];
    const client = new OfficeClient({ cwd: repo.dir, onEvent: (event) => events.push(event), command: { file: process.execPath, args: ["--import", new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href, fileURLToPath(new URL("./fixture-main.testutil.ts", import.meta.url))] } }); clients.push(client);
    const opened = await client.request<{ cwd: string }>({ action: "open", soldier: "scout" });
    const first = JSON.parse((await client.request<TurnResult>({ action: "send", soldier: "scout", text: "inspect" })).text);
    const second = JSON.parse((await client.request<TurnResult>({ action: "send", soldier: "scout", text: "inspect" })).text);
    expect(first.pid).toBe(second.pid);
    expect(second.history).toEqual(["inspect", "inspect"]);
    const pending = client.request<TurnResult>({ action: "send", soldier: "scout", text: "partial" });
    await until(() => events.some((event) => event.type === "tool_call"));
    await client.close();
    // MSG-4: shutdown cuts the turn short, so it ends interrupted.
    expect((await pending).status).toBe("interrupted");
    expect(() => process.kill(first.pid, 0)).toThrow();
    // WSP-11: the read-only snapshot's edit is reported as a read-violation and not kept.
    expect(events.find((event) => event.type === "read_violation")?.data).toMatchObject({ files: ["partial.txt"] });
    await expect(readFile(join(opened.cwd, "partial.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(client.request({ action: "army" })).rejects.toThrow("closed");
  }, 40_000);

  windowsOnly("accepts a one-shot credential pipe, keeps serving after EOF, and exits on authenticated shutdown", async () => {
    const repo = makeRepo(); repos.push(repo);
    const runtime = launch(repo.dir);
    runtime.child.stdin.end(`${JSON.stringify({ credential, mode: "live" })}\n`);
    await until(() => runtime.events.some((event) => event.type === "ready") || runtime.child.exitCode !== null);
    expect(runtime.diagnostic()).toBe("");
    const ready = runtime.events.find((event) => event.type === "ready");
    expect(ready).toBeDefined();
    const url = (ready!.data as { url: string }).url;
    const first = JSON.parse((await request<TurnResult>(url, { action: "send", soldier: "scout", text: "inspect" })).text);
    const second = JSON.parse((await request<TurnResult>(url, { action: "send", soldier: "scout", text: "inspect" })).text);
    expect(first.pid).toBe(second.pid); expect(second.history).toEqual(["inspect", "inspect"]);
    await request(url, { action: "shutdown" });
    expect(await runtime.exited).toBe(0);
    expect(() => process.kill(first.pid, 0)).toThrow();
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  windowsOnly("detects an abruptly exited launcher after bootstrap EOF and closes its native child, reporting its read-only writes", async () => {
    const repo = makeRepo(); repos.push(repo);
    const runtime = launch(repo.dir, ["--launcher"]);
    await until(() => runtime.events.some((event) => event.type === "ready"));
    const ready = runtime.events.find((event) => event.type === "ready")!.data as { url: string; pid: number };
    const opened = await request<{ cwd: string }>(ready.url, { action: "open", soldier: "scout" });
    const native = JSON.parse((await request<TurnResult>(ready.url, { action: "send", soldier: "scout", text: "inspect" })).text);
    const pending = request<TurnResult>(ready.url, { action: "send", soldier: "scout", text: "partial" }).then((result) => result, () => undefined);
    await until(() => runtime.events.some((event) => event.type === "tool_call"));
    runtime.child.stdin.end("exit without cleanup\n");
    await runtime.exited;
    const result = await pending;
    if (result) expect(result.status).toBe("interrupted");
    await until(() => { try { process.kill(native.pid, 0); return false; } catch { return true; } });
    await expect(readFile(join(opened.cwd, "partial.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await until(async () => { try { await readFile(join(repo.dir, ".shadow", "v2", "post-office.lock")); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; } });
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
    const logs = join(repo.dir, ".shadow", "v2", "logs");
    const records = (await Promise.all((await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")))).join("\n");
    expect(records.match(/"type":"guard"/g)).toHaveLength(2);
    expect(records.match(/"type":"delivery"/g)).toHaveLength(2);
    expect(records).toMatch(/"type":"read_violation","data":\{"files":\["partial\.txt"\]/);
    await until(() => { try { process.kill(ready.pid, 0); return false; } catch { return true; } });
    await runtime.closed;
    expect(await readFile(join(repo.dir, "launcher-stderr.log"), "utf8")).toBe("");
  }, 30_000);
});

describe("the bootstrap's starter", () => {
  // A stand-in post office: it reports the bootstrap line it received as an event, then waits for stdin to end.
  const stub = `const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.once("line", (line) => {
      console.log(JSON.stringify({ type: "bootstrap", data: JSON.parse(line) }));
      console.log(JSON.stringify({ type: "ready", data: { url: "http://127.0.0.1:9" } }));
    });
    rl.once("close", () => process.exit(0));`;
  const echo = { file: process.execPath, args: ["-e", stub, "--"] };
  async function bootstrapOf(options: { starter?: number }): Promise<Record<string, unknown>> {
    const events: OfficeEvent[] = [];
    const client = new OfficeClient({ cwd: process.cwd(), command: echo, credential, lease: { session: "s1" }, onEvent: (event) => events.push(event), ...options });
    clients.push(client);
    await client.endpoint();
    await until(() => events.some((event) => event.type === "bootstrap"));
    return events.find((event) => event.type === "bootstrap")!.data as Record<string, unknown>;
  }

  it("sends Claude Code's pid as starter, after the credential and lease", async () => {
    expect(await bootstrapOf({ starter: 4242 })).toEqual({ credential, mode: "mod", lease: { session: "s1" }, starter: 4242 });
  });

  it("sends no starter when none is given", async () => {
    expect(await bootstrapOf({})).toEqual({ credential, mode: "mod", lease: { session: "s1" } });
  });

  it("refuses a starter that is not a positive safe integer", () => {
    for (const starter of [0, -1, 1.5, Number.NaN, 2 ** 53]) expect(() => new OfficeClient({ cwd: process.cwd(), command: echo, starter })).toThrow("starter must be a positive integer pid");
  });
});
