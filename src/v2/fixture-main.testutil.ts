import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { makeRoster } from "../core/roster.testutil.js";
import { ClaudeChannel } from "./claude.js";
import type { ChannelFactory } from "./channel.js";
import { runPostOffice } from "./main.js";

export const credential = "ab".repeat(32);
export const roster = makeRoster({ scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false } });
const fake = fileURLToPath(new URL("../../test/fakes/claude.mjs", import.meta.url));
export const factory: ChannelFactory = (options) => new ClaudeChannel({ ...options, interruptTimeoutMs: 500, command: { file: process.execPath, args: [fake] } });
/** Polls every 10 ms for `timeoutMs` (6 s by default); `what` names the event in the failure, so a missing event reads differently from slow setup. */
export async function until(check: () => boolean | Promise<boolean>, { timeoutMs = 6000, what = "expected integration event" } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`${what} did not arrive within ${timeoutMs} ms`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--launcher")) {
    const cwd = process.argv[process.argv.indexOf("--cwd") + 1]!;
    const diagnostic = openSync(resolve(cwd, "launcher-stderr.log"), "a");
    const child = spawn(process.execPath, ["--import", new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href, fileURLToPath(import.meta.url), "--cwd", cwd], { cwd, detached: true, windowsHide: true, stdio: ["pipe", "inherit", diagnostic] });
    closeSync(diagnostic);
    child.stdin.end(`${JSON.stringify({ credential, mode: "live" })}\n`);
    // Abrupt exit skips all launcher cleanup without an OS command that might kill its tree.
    process.stdin.once("data", () => process.exit(99));
    setInterval(() => {}, 1000);
  } else await runPostOffice({ roster, channelFactory: factory });
}
