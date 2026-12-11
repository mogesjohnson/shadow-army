import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as managedProcesses from "./processTree.js";
import { CANNOT_LIST, type TurnUsage } from "./channel.js";
import { AcpChannel, type Frame } from "./acp.js";

/** The smallest ACP adapter: `list()` is the base class's own, whatever the vendor. */
class TestAcpChannel extends AcpChannel {
  constructor() {
    super({ cwd: tmpdir(), model: "synthetic", instructions: "", onEvent: () => {}, command: { file: process.execPath } }, { cli: "acp-test", fixtureVersion: "0.0.0", resumeMethod: "session/load" });
  }
  protected args(): string[] { return []; }
  protected sessionMeta(): Frame { return {}; }
  protected canResume(): boolean { return false; }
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
