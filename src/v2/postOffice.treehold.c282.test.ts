// Review 282 on PO-8's process-tree hold: an incomplete listing (C1), PO-10's stop budget (C2), a process the stop could not
// end (C3) and a declared language server (C4). A fake channel with a fake tree and fake process operations; no real CLI runs
// and no real process is ended.
import { describe, expect, it } from "vitest";
import type { ChannelOptions, NativeChannel, SessionService } from "./channel.js";
import type { EndResult, SweepOps } from "./contain/sweep.js";
import type { Identity } from "./contain/trees.js";
import { credential, roster, until } from "./fixture-main.testutil.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";

useOfficeHooks();

const CHILD = { pid: 900, startTime: 90 }, OTHER = { pid: 901, startTime: 91 }, SERVER = { pid: 950, startTime: 95 }, HELPER = { pid: 951, startTime: 96 };
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Fake {
  tree: Identity[];
  /** How many listings in a row come back incomplete. */
  fail: number;
  onTurn?: (turn: number) => void;
  services?: SessionService[];
  /** `hang`: each end waits until its signal aborts, as a busy host's helper call would. */
  end?: "ended" | "declined" | "hang";
  commands?: Record<number, string>;
}

async function office(fake: Fake) {
  const repo = makeRepo(); repos.push(repo);
  const events: OfficeEvent[] = [], signals: (AbortSignal | undefined)[] = [];
  let sends = 0, closes = 0, turns = 0;
  const ops: SweepOps = { platform: "linux", trust: null, wait: async () => {}, now: () => 0,
    commandOf: async (pid) => fake.commands?.[pid] ?? `fake ${pid}`,
    probe: async (pid) => pid === process.pid ? 1 : fake.tree.find((one) => one.pid === pid)?.startTime ?? "absent",
    endIdentity: async (target, _tree, signal): Promise<EndResult> => {
      signals.push(signal);
      if (fake.end === "hang") return new Promise((done) => signal?.addEventListener("abort", () => done("declined"), { once: true }));
      if (fake.end === "declined") return "declined";
      fake.tree.splice(0, fake.tree.length, ...fake.tree.filter((one) => one.pid !== target.pid));
      return "ended";
    } };
  const channel = (options: ChannelOptions): NativeChannel => ({
    guardian: { pid: 600, startTime: 6 },
    async started() {},
    ...(fake.services ? { services: async () => fake.services! } : {}),
    async list() {
      if (fake.fail > 0) { fake.fail--; return { status: "incomplete", reason: "the supervisor timed out", lastVerified: [...fake.tree] }; }
      return { status: "listed", processes: [...fake.tree] };
    },
    async send(text) { sends++; fake.onTurn?.(++turns); void options; return { status: "completed", text, refusal: false }; },
    async interrupt() {}, async respondApproval() {},
    async close() { closes++; fake.tree.splice(0); },
  });
  const made = await PostOffice.create({ cwd: repo.dir, credential, roster, processOps: ops, backgroundPollMs: 5, treeNoticeMs: 600_000, restartDelaysMs: [0, 0, 0],
    onEvent: (event) => events.push(event), channelFactory: channel });
  offices.push(made);
  const of = (type: string) => events.filter((event) => event.type === type).map((event) => event.data as Record<string, any>);
  return { made, repo, of, signals, sent: () => sends, closed: () => closes };
}

describe("review 282: PO-8's process-tree hold", () => {
  it("C1: tries a transient incomplete start listing again, and sends nothing when it never completes", async () => {
    const fake: Fake = { tree: [], fail: 1 };
    const { made, sent } = await office(fake);
    await made.open("scout");
    expect((await made.send("scout", "one")).status).toBe("completed");
    fake.fail = Infinity;
    const result = await made.send("scout", "two");
    expect([result.status, sent()]).toEqual(["interrupted", 1]);
    expect(result.error?.message).toMatch(/could not be listed before the turn.*nothing was sent/);
  });

  it("C1: tries a transient incomplete end listing again under the guard, and holds the turn for the child it then finds", async () => {
    const fake: Fake = { tree: [], fail: 0 };
    fake.onTurn = () => { fake.tree.push(CHILD); fake.fail = 1; };
    const { made, of } = await office(fake);
    await made.open("scout");
    let done = false;
    const run = made.send("scout", "build").finally(() => { done = true; });
    await until(() => of("background_work").length > 0);
    expect(of("background_work")[0]).toMatchObject({ processes: [CHILD] });
    await wait(40);
    expect(done).toBe(false);
    fake.tree.splice(0);
    expect((await run).status).toBe("completed");
  });

  it("C1: with no complete end listing, interrupts the turn through containment's recovery and takes no other turn", async () => {
    const fake: Fake = { tree: [], fail: 0 };
    fake.onTurn = (turn) => { if (turn === 1) { fake.tree.push(CHILD); fake.fail = Infinity; } };
    const { made, of, closed } = await office(fake);
    await made.open("scout");
    const result = await made.send("scout", "build");
    expect(result.status).toBe("interrupted");
    expect(result.error?.message).toMatch(/could not be listed after the turn.*the session was closed to end them/);
    expect(of("containment_turn")).toHaveLength(1);
    expect(closed()).toBeGreaterThan(0);
    await expect(made.send("scout", "next")).rejects.toThrow(/down/);
    // A reconnect starts the CLI again once no process the tree record names still runs (PO-15).
    fake.fail = 0;
    await made.open("scout");
    expect((await made.send("scout", "next")).status).toBe("completed");
  });

  it("C2, C3: s's ends and listing share PO-10's 10 s, each identity left is named, and the session takes no other turn", async () => {
    const fake: Fake = { tree: [], fail: 0, end: "hang" };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(CHILD, OTHER); };
    const { made, of, signals } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    const asked = performance.now();
    await made.interrupt("scout");
    const result = await run;
    expect(performance.now() - asked).toBeLessThan(14_000);
    expect(result.error?.message).toMatch(/2 processes it started could not be ended \(pid 900, 901\), so the session was closed to end them/);
    expect(of("containment_turn")).toHaveLength(1);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    expect(of("down").at(-1)).toMatchObject({ processes: [CHILD, OTHER] });
    // C3: the processes stay the stopped turn's: no other turn starts beside them, and a reconnect ends the CLI's tree first.
    await expect(made.send("scout", "next")).rejects.toThrow(/down/);
    await made.open("scout");
    expect(fake.tree).toEqual([]);
    expect((await made.send("scout", "next")).status).toBe("completed");
  }, 30_000);

  it("C4: a declared language server and its helper started during a turn hold nothing, and s leaves them running", async () => {
    const services: SessionService[] = [{ name: "typescript7", command: "node", args: ["/plugins/ts/scripts/start-server.mjs"], helpers: ["--lsp --stdio"] }];
    const commands = { [SERVER.pid]: `"C:\\Program Files\\nodejs\\node.exe" /plugins/ts/scripts/start-server.mjs`, [HELPER.pid]: "/tools/tsgo --lsp --stdio", [CHILD.pid]: "npm run build" };
    const fake: Fake = { tree: [], fail: 0, services, commands };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(SERVER, HELPER); if (turn === 2) fake.tree.push(CHILD); };
    const { made, of } = await office(fake);
    await made.open("scout");
    expect((await made.send("scout", "edit a.ts")).status).toBe("completed");
    expect(of("background_work")).toEqual([]);
    // A build the turn starts is still its work; s ends it and leaves the server and its helper running.
    const run = made.send("scout", "build");
    await until(() => of("background_work").length > 0);
    expect(of("background_work")[0]).toMatchObject({ processes: [CHILD] });
    await made.interrupt("scout");
    expect((await run).error?.message).toMatch(/1 process it started was ended/);
    expect(fake.tree).toEqual([SERVER, HELPER]);
  });

  it("C4: the helper's command alone, with no declared server running, is the turn's work", async () => {
    const services: SessionService[] = [{ name: "typescript7", command: "node", args: ["/plugins/ts/scripts/start-server.mjs"], helpers: ["--lsp --stdio"] }];
    const fake: Fake = { tree: [], fail: 0, services, commands: { [HELPER.pid]: "/tools/tsgo --lsp --stdio" } };
    fake.onTurn = (turn) => { if (turn === 1) fake.tree.push(HELPER); };
    const { made, of } = await office(fake);
    await made.open("scout");
    const run = made.send("scout", "run tsgo");
    await until(() => of("background_work").length > 0);
    fake.tree.splice(0);
    expect((await run).status).toBe("completed");
  });
});
