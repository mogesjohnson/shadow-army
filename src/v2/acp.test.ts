import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import { CANNOT_LIST, type ChannelEvent, type TurnUsage } from "./channel.js";
import { AcpChannel, type AcpChannelOptions, type Frame } from "./acp.js";

/** The smallest ACP adapter: `list()` is the base class's own, whatever the vendor. */
class TestAcpChannel extends AcpChannel {
  constructor(options: Partial<AcpChannelOptions> = {}, private readonly resumable = false) {
    super({ cwd: tmpdir(), model: "synthetic", instructions: "", onEvent: () => {}, command: { file: process.execPath }, ...options }, { cli: "acp-test", fixtureVersion: "0.0.0", resumeMethod: "session/load" });
  }
  protected args(): string[] { return []; }
  protected sessionMeta(): Frame { return {}; }
  protected canResume(): boolean { return this.resumable; }
  protected turnUsage(): TurnUsage | undefined { return undefined; }
}

const channels: AcpChannel[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(channels.splice(0).map((channel) => channel.close()));
});

function start(list?: () => Promise<unknown>): TestAcpChannel {
  vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
    droppedPath: [], pid: 41, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exited: new Promise(() => {}), close: async () => {}, ...(list ? { list } : {}),
  } as unknown as managedProcesses.ManagedProcess);
  const channel = new TestAcpChannel();
  channels.push(channel);
  return channel;
}

describe("AcpChannel.list (review 301 C1)", () => {
  it("passes the driver's complete listing through, each process as pid and start time only", async () => {
    const tree = [{ pid: 41, startTime: 1_795_000_000_001 }, { pid: 42, startTime: 1_795_000_000_002 }];
    const channel = start(async () => tree.map((entry) => ({ ...entry, command: "agent" })));
    expect(await channel.list()).toEqual({ status: "listed", processes: tree });
  });

  it("passes a typed incomplete listing through unchanged", async () => {
    const incomplete = { status: "incomplete" as const, reason: "the query failed", lastVerified: [{ pid: 41, startTime: 1 }] };
    const channel = start(async () => incomplete);
    expect(await channel.list()).toEqual(incomplete);
  });

  it("reports CANNOT_LIST, never an empty listing, where the driver can't list", async () => {
    const channel = start();
    expect(await channel.list()).toEqual({ status: "incomplete", reason: CANNOT_LIST, lastVerified: [] });
  });

  it("reports an incomplete listing when the process never started", async () => {
    vi.spyOn(managedProcesses, "spawnManagedProcess").mockRejectedValueOnce(new Error("spawn failed"));
    const channel = new TestAcpChannel();
    channels.push(channel);
    expect(await channel.list()).toEqual({ status: "incomplete", reason: "the acp-test process did not start", lastVerified: [] });
  });
});

describe("AcpChannel resume accounting (review 321 C1)", () => {
  /** An agent that answers `initialize`, then `session/load` as `load` says: an error answer, or nothing, then an exit. */
  async function resumeWith(load: "refuse" | "die" | "unoffered") {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    let exit!: (value: { code: number; signal: null }) => void;
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline; (newline = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(newline + 1)) {
        const frame = JSON.parse(buffer.slice(0, newline));
        if (frame.method === "initialize") stdout.write(`${JSON.stringify({ id: frame.id, result: { protocolVersion: 1 } })}\n`);
        if (frame.method !== "session/load") continue;
        if (load === "refuse") stdout.write(`${JSON.stringify({ id: frame.id, error: { code: -32002, message: "Resource not found: gone" } })}\n`);
        else { stdout.end(); stderr.end(); exit({ code: 1, signal: null }); }
      }
    });
    vi.spyOn(managedProcesses, "spawnManagedProcess").mockResolvedValueOnce({
      droppedPath: [], pid: 41, stdin, stdout, stderr, exited: new Promise((resolve) => { exit = resolve; }), close: async () => {},
    } as unknown as managedProcesses.ManagedProcess);
    const events: ChannelEvent[] = [];
    channels.push(new TestAcpChannel({ resumeSessionId: "gone", onEvent: (event) => events.push(event) }, load !== "unoffered"));
    for (let tries = 0; tries < 300 && !events.some((event) => event.type === "closed"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    return events.find((event) => event.type === "closed")?.data as { resumeFailed?: boolean } | undefined;
  }

  it("counts an agent's error answer to the resume as a refused resume", async () => {
    expect(await resumeWith("refuse")).toMatchObject({ resumeFailed: true });
  });

  it("counts an agent that cannot resume as a refused resume", async () => {
    expect(await resumeWith("unoffered")).toMatchObject({ resumeFailed: true });
  });

  it("counts an agent that dies before answering the resume as a crash", async () => {
    expect(await resumeWith("die")).toMatchObject({ resumeFailed: false });
  });
});
