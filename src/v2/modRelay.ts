import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "../workspace/git.js";
import { OfficeClient } from "./client.js";
import { redact } from "./logs.js";

/** The mod owns this relay; its detached post office can finish guards after native unload. */
export async function runModRelay(options: { cwd?: string; command?: { file: string; args: string[] } } = {}): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let credential = "";
  let client: OfficeClient | undefined;
  let closing: Promise<void> | undefined;
  let outputLost = false;
  let errorLost = false;
  const stop = () => closing ??= (async () => {
    try {
      await client?.close();
      // The mod's only proof that the post office closed (C5): its exit, as observed here.
      if (client?.exit) output({ type: "post_office_exit", data: client.exit });
    } catch (error) {
      process.exitCode = 1;
      if (!errorLost) process.stderr.write(`${String(redact(String(error), [credential]))}\n`);
    } finally { input.close(); process.stdin.destroy(); credential = ""; }
  })();
  const output = (event: unknown) => {
    if (!outputLost) process.stdout.write(`${JSON.stringify(redact(event, [credential]))}\n`);
  };
  process.stdout.on("error", () => { outputLost = true; void stop(); });
  process.stderr.on("error", () => { errorLost = true; void stop(); });
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  try {
    const line = await new Promise<string>((done, fail) => {
      const timer = setTimeout(() => fail(new Error("mod relay requires stdin bootstrap")), 10_000);
      input.once("line", (value) => { clearTimeout(timer); value.length <= 512 ? done(value) : fail(new Error("mod relay bootstrap exceeds 512 characters")); });
      input.once("close", () => { clearTimeout(timer); fail(new Error("mod relay ended before bootstrap")); });
    });
    let bootstrap: unknown;
    try { bootstrap = JSON.parse(line); } catch { throw new Error("invalid mod relay bootstrap"); }
    if (!bootstrap || typeof bootstrap !== "object" || !("credential" in bootstrap) || !("session" in bootstrap) ||
      typeof bootstrap.credential !== "string" || !/^[a-f0-9]{64}$/i.test(bootstrap.credential) ||
      typeof bootstrap.session !== "string" || !bootstrap.session.length || bootstrap.session.length > 128) throw new Error("mod relay requires a credential and session id");
    credential = bootstrap.credential;
    // Claude Code's pid. A mod that doesn't send it gets the process that launched this relay, which is Claude Code
    // itself (the mod spawns the relay), so a relay reloaded under the same Claude Code names the same starter.
    const starter = "starter" in bootstrap ? bootstrap.starter : process.ppid;
    if (typeof starter !== "number" || !Number.isSafeInteger(starter) || starter <= 0) throw new Error("mod relay starter must be a positive integer pid");
    const index = process.argv.indexOf("--cwd");
    const cwd = options.cwd ?? (index >= 0 ? process.argv[index + 1] ?? "" : process.cwd());
    client = new OfficeClient({ cwd, credential, lease: { session: bootstrap.session }, starter, command: options.command,
      onEvent: (event) => {
        if (event.type === "post_office_exit") return; // only the relay reports that exit
        output(event);
        if (!event.soldier && event.type === "closed") void stop();
      },
      // C11: an exit with no `closed` still ends the relay; stop() reports it once.
      onExit: () => { void stop(); },
    });
    const url = await client.endpoint();
    // M1-AC25: the post office keeps .shadow under this canonical root, so the mod names logs from it, not from its cwd.
    output({ type: "ready", data: { url, root: await repoRoot(cwd) } });
  } catch (error) {
    process.exitCode = 1;
    if (!errorLost) process.stderr.write(`${String(redact(String(error), [credential]))}\n`);
    await stop();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runModRelay();
