import { spawn } from "node:child_process";
import { rmdirSync, symlinkSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { repoRoot } from "../workspace/git.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { windowsOnly } from "./windowsOnly.testutil.js";
import { until } from "./fixture-main.testutil.js";

windowsOnly("the actual mod relay exposes only a loopback endpoint and releases its detached helper", async () => {
  const repo = makeRepo();
  const credential = "d2".repeat(32);
  const entry = fileURLToPath(new URL("../../dist/v2/modRelay.js", import.meta.url));
  // M1-AC25: started through a junction to a subfolder, the relay still names the post office's canonical root.
  const alias = join(tmpdir(), `shadow-alias-${process.pid}-${Date.now()}`);
  symlinkSync(join(repo.dir, "src"), alias, "junction");
  const relay = spawn(process.execPath, [entry, "--cwd", alias], { cwd: repo.dir, windowsHide: true, stdio: "pipe" });
  const closed = new Promise<number | null>((done) => relay.once("close", done));
  let output = "", diagnostic = "";
  relay.stdout.on("data", (chunk) => { output += chunk; });
  relay.stderr.on("data", (chunk) => { diagnostic += chunk; });
  let endpoint: string | undefined;
  try {
    relay.stdin.end(`${JSON.stringify({ credential, session: "native-mod-session" })}\n`);
    await until(() => output.includes('"type":"ready"') || relay.exitCode !== null);
    const ready = output.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.type === "ready");
    expect(ready).toBeDefined();
    endpoint = ready.data.url;
    expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(ready.data.root).toBe(await repoRoot(repo.dir));
    const headers = { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" };
    const command = (action: string, session?: string) => fetch(`${endpoint}/command`, { method: "POST", headers, body: JSON.stringify({ action, session }) });
    expect((await command("army")).status).toBe(200);
    expect((await command("renew", "old-session")).status).toBe(400);
    expect((await command("renew", "native-mod-session")).status).toBe(200);
    expect((await command("release", "native-mod-session")).status).toBe(200);
    expect(await closed).toBe(0);
    // C5: the relay's last line is the post office's exit it observed, the mod's only proof that it closed.
    expect(output.split("\n").filter(Boolean).map((line) => JSON.parse(line)).at(-1)).toEqual({ type: "post_office_exit", data: { code: 0, signal: null } });
    expect(output + diagnostic).not.toContain(credential);
    expect(diagnostic).toBe("");
    await expect(readFile(join(repo.dir, ".shadow", "v2", "post-office.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (relay.exitCode === null && relay.signalCode === null) {
      if (endpoint) await fetch(`${endpoint}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "shutdown" }) }).catch(() => {});
      relay.kill("SIGTERM"); await closed;
    }
    rmdirSync(alias);
    repo.cleanup();
  }
}, 40_000);

it("reports a post office exit after readiness even without a closed event (C11)", async () => {
  const repo = makeRepo();
  const office = join(repo.dir, "office.mjs"), driver = join(repo.dir, "driver.mjs");
  // A post office that becomes ready, then exits on its own without emitting `closed`.
  await writeFile(office, `process.stdin.once("data", () => { process.stdout.write(JSON.stringify({ type: "ready", data: { url: "http://127.0.0.1:1" } }) + "\\n"); setTimeout(() => process.exit(3), 50); });\n`);
  const relayUrl = pathToFileURL(fileURLToPath(new URL("../../dist/v2/modRelay.js", import.meta.url))).href;
  await writeFile(driver, `import { runModRelay } from ${JSON.stringify(relayUrl)};\nawait runModRelay({ command: { file: process.execPath, args: [${JSON.stringify(office)}] } });\n`);
  const relay = spawn(process.execPath, [driver, "--cwd", repo.dir], { cwd: repo.dir, windowsHide: true, stdio: "pipe" });
  const closed = new Promise<number | null>((done) => relay.once("close", done));
  let output = "";
  relay.stdout.on("data", (chunk) => { output += chunk; });
  try {
    relay.stdin.write(`${JSON.stringify({ credential: "d3".repeat(32), session: "native-mod-session" })}\n`); // stdin stays open, as the mod's does
    await closed;
    const events = output.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(events.map((event) => event.type)).toEqual(["ready", "post_office_exit"]);
    expect(events[1].data).toEqual({ code: 3, signal: null });
  } finally {
    if (relay.exitCode === null && relay.signalCode === null) { relay.kill("SIGTERM"); await closed; }
    repo.cleanup();
  }
}, 20_000);

it("forwards the policy start lines in the office's order: policy before ready, the soldier's line and note after it (review 272 C1)", async () => {
  const repo = makeRepo();
  const office = join(repo.dir, "office.mjs"), driver = join(repo.dir, "driver.mjs");
  const lines = [
    { type: "policy", data: { source: "default", hash: "abcdef123456", message: "soldier policy · default · abcdef123456" } },
    { type: "ready", data: { url: "http://127.0.0.1:1" } },
    { type: "soldier_policy", soldier: "scout", data: { entry: "claude *", message: "scout · claude synthetic · entry claude * · review · read-only (orchestratorDelegate.md)" } },
    { type: "policy_note", soldier: "scout", data: { message: "scout: the policy holds and it takes no build" } },
  ];
  // A post office that writes `policy` and `ready` at start, and the soldier's lines a little later, when a soldier opens.
  await writeFile(office, `const lines = ${JSON.stringify(lines)};
process.stdin.once("data", () => {
  for (const line of lines.slice(0, 2)) process.stdout.write(JSON.stringify(line) + "\\n");
  setTimeout(() => { for (const line of lines.slice(2)) process.stdout.write(JSON.stringify(line) + "\\n"); setTimeout(() => process.exit(0), 100); }, 400);
});\n`);
  const relayUrl = pathToFileURL(fileURLToPath(new URL("../../dist/v2/modRelay.js", import.meta.url))).href;
  await writeFile(driver, `import { runModRelay } from ${JSON.stringify(relayUrl)};\nawait runModRelay({ command: { file: process.execPath, args: [${JSON.stringify(office)}] } });\n`);
  const relay = spawn(process.execPath, [driver, "--cwd", repo.dir], { cwd: repo.dir, windowsHide: true, stdio: "pipe" });
  const closed = new Promise<number | null>((done) => relay.once("close", done));
  let output = "";
  relay.stdout.on("data", (chunk) => { output += chunk; });
  try {
    relay.stdin.write(`${JSON.stringify({ credential: "d3".repeat(32), session: "native-mod-session" })}\n`);
    await closed;
    const events = output.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(events.map((event) => event.type)).toEqual(["policy", "ready", "soldier_policy", "policy_note", "post_office_exit"]);
    expect(events[0].data.message).toBe(lines[0]!.data.message);
    expect(events[3].data.message).toBe(lines[3]!.data.message);
  } finally {
    if (relay.exitCode === null && relay.signalCode === null) { relay.kill("SIGTERM"); await closed; }
    repo.cleanup();
  }
}, 20_000);

/** Starts the real relay with this bootstrap, reads the lock it makes, and shuts it down. */
async function lockedStarter(bootstrap: Record<string, unknown>): Promise<number> {
  const repo = makeRepo();
  const credential = "d3".repeat(32);
  const entry = fileURLToPath(new URL("../../dist/v2/modRelay.js", import.meta.url));
  const relay = spawn(process.execPath, [entry, "--cwd", repo.dir], { cwd: repo.dir, windowsHide: true, stdio: "pipe" });
  const closed = new Promise<number | null>((done) => relay.once("close", done));
  let output = "", diagnostic = "";
  relay.stdout.on("data", (chunk) => { output += chunk; });
  relay.stderr.on("data", (chunk) => { diagnostic += chunk; });
  let endpoint: string | undefined;
  try {
    relay.stdin.end(`${JSON.stringify({ credential, session: "starter-session", ...bootstrap })}\n`);
    await until(() => output.includes('"type":"ready"') || relay.exitCode !== null);
    const ready = output.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.type === "ready");
    expect(diagnostic).toBe("");
    endpoint = ready.data.url;
    // PO-1's lock folder holds numbered generations; the highest one is the live holder.
    const folder = join(repo.dir, ".shadow", "v2", "lock");
    const newest = (await readdir(folder)).filter((name) => /^\d+\.lock$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b)).at(-1)!;
    const lock = JSON.parse(await readFile(join(folder, newest), "utf8")) as { starter: { pid: number } };
    const release = await fetch(`${endpoint}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "release", session: "starter-session" }) });
    expect(release.status).toBe(200);
    expect(await closed).toBe(0);
    // The detached post office frees its folder after the relay exits.
    await until(async () => { try { await readFile(join(repo.dir, ".shadow", "v2", "post-office.lock")); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; } });
    return lock.starter.pid;
  } finally {
    if (relay.exitCode === null && relay.signalCode === null) {
      if (endpoint) await fetch(`${endpoint}/command`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "shutdown" }) }).catch(() => {});
      relay.kill("SIGTERM"); await closed;
    }
    repo.cleanup();
  }
}

windowsOnly("the relay records the bootstrap's starter as the lock's starter", async () => {
  // A live process that is not the relay's parent, so only a forwarded starter can explain the lock.
  const host = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  try {
    expect(await lockedStarter({ starter: host.pid })).toBe(host.pid);
  } finally { host.kill(); }
}, 40_000);

windowsOnly("the relay takes the process that launched it as the starter when the bootstrap names none", async () => {
  expect(await lockedStarter({})).toBe(process.pid);
}, 40_000);

windowsOnly("the relay refuses a starter that is not a positive integer pid", async () => {
  await expect(lockedStarter({ starter: "12" })).rejects.toThrow(/starter/);
}, 40_000);
