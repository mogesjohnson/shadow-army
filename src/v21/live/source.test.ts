import { afterEach, describe, expect, it, vi } from "vitest";
import type { OfficeEvent } from "../../v2/postOffice.js";
import { ARMY_CLOSED, TURN, approval, armyWith, opened } from "./events.fixture.js";
import { LOCK_HELD, createSource, fixtureSource, liveSource, nativeAnswer, type Office, type Source, type Wire } from "./source.js";
import type { FoldState } from "./fold.js";

const sources: Source[] = [];
afterEach(async () => { await Promise.all(sources.splice(0).map((s) => s.close())); });
const tick = (ms = 80) => new Promise((done) => setTimeout(done, ms));

/** An in-memory office: records commands, answers army from `army`, refuses what `refuse` names. */
function memory(army: () => unknown = () => armyWith("idle"), refuse?: (c: Record<string, unknown>) => string | undefined) {
  const calls: Record<string, unknown>[] = [];
  let wire!: Wire;
  let closed = 0;
  const source = createSource((w) => {
    wire = w;
    const office: Office = {
      request: async (c) => { calls.push(c); const no = refuse?.(c); if (no) throw new Error(no); return (c.action === "army" ? army() : { ok: true }) as never; },
      close: async () => { closed++; },
    };
    return office;
  }, { now: () => "12:00:00" });
  sources.push(source);
  const draws: FoldState[] = [];
  source.subscribe((s) => draws.push(s));
  return { source, calls, draws, wire: () => wire, closed: () => closed };
}

describe("T3 source over an office", () => {
  it("folds a burst of events into one redraw and asks army() again after opened", async () => {
    const m = memory();
    await m.source.start();
    for (const e of TURN) m.wire().event(e);
    expect(m.draws).toHaveLength(0);
    await tick();
    expect(m.draws).toHaveLength(1);
    expect(m.calls.filter((c) => c.action === "army")).toHaveLength(2);
    expect(m.source.state().costUsd).toBe(0.41);
  });

  it("answers 1, 2 and 3 in claude's native shape and drops the decision", async () => {
    const m = memory(() => armyWith("working"));
    await m.source.start();
    const request = { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" }, permission_suggestions: [{ type: "addRules" }] };
    m.wire().event({ soldier: "iron", type: "approval", data: { type: "control_request", request_id: "r9", request } });
    expect(m.source.state().decisions).toHaveLength(1);
    await m.source.answer("iron", "r9", 2);
    expect(m.calls.at(-1)).toEqual({ action: "approval", soldier: "iron", requestId: "r9", response: { behavior: "allow", updatedInput: { command: "ls" }, updatedPermissions: [{ type: "addRules" }] } });
    expect(m.source.state().decisions).toHaveLength(0);
    expect(nativeAnswer(request, 1)).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    expect(nativeAnswer(request, 3)).toMatchObject({ behavior: "deny" });
  });

  it("a refused send changes nothing; an accepted one is noted at its first event", async () => {
    const m = memory(() => armyWith("working"), (c) => (c.action === "send" && c.text === "no" ? "iron already has a running turn" : undefined));
    await m.source.start();
    const before = m.source.state();
    await expect(m.source.send("iron", "no")).rejects.toThrow(/running turn/);
    await tick();
    expect(m.source.state()).toBe(before);
    expect(m.draws).toHaveLength(0);
    const m2 = memory(() => armyWith("idle"));
    await m2.source.start();
    // The in-memory reply settles on a later microtask, so the event below lands while the send is open.
    const sent = m2.source.send("iron", "add a toggle");
    expect(m2.source.state().sent).toBe(0);
    m2.wire().event({ soldier: "iron", type: "text", data: "on it" });
    expect(m2.source.state()).toMatchObject({ sent: 1, soldiers: [{ id: "iron", life: "work" }, {}] });
    await sent;
  });

  it("review 204 C2: a send the office accepted is noted when its reply arrives with no soldier event yet", async () => {
    const m = memory();
    await m.source.start();
    await m.source.send("iron", "add a toggle");
    expect(m.source.state().sent).toBe(1);
  });

  it("review 204 C1: opened and down during a send the office then refuses do not note it", async () => {
    let release!: (e: Error) => void;
    let wire!: Wire;
    const source = createSource((w) => {
      wire = w;
      return { request: (c) => (c.action === "army" ? Promise.resolve(armyWith("idle") as never) : new Promise<never>((_, no) => { release = no; })), close: async () => {} };
    }, { now: () => "12:00:00" });
    sources.push(source);
    await source.start();
    const sent = source.send("iron", "add a toggle");
    wire.event(opened("iron"));
    wire.event({ soldier: "iron", type: "down", data: { reason: "lease lost" } });
    release(new Error("lease lost"));
    await expect(sent).rejects.toThrow(/lease lost/);
    expect(source.state().sent).toBe(0);
  });

  it("review: a second send during a streaming turn is refused before any event can note it", async () => {
    let wire!: Wire;
    const source = createSource((w) => { wire = w; return { request: (c) => (c.action === "army" ? Promise.resolve(armyWith("idle") as never) : new Promise<never>(() => {})), close: async () => {} }; });
    sources.push(source);
    await source.start();
    void source.send("iron", "first");
    wire.event({ soldier: "iron", type: "text", data: "a" });
    await expect(source.send("iron", "second")).rejects.toThrow(/waiting/);
    wire.event({ soldier: "iron", type: "text", data: "b" });
    expect(source.state().sent).toBe(1);
  });

  it("review: a question asked after army() was sent survives its slower answer", async () => {
    let answer!: (v: unknown) => void;
    let calls = 0;
    let wire!: Wire;
    const source = createSource((w) => {
      wire = w;
      return { request: (c) => (c.action !== "army" ? Promise.resolve({} as never) : ++calls === 1 ? Promise.resolve(armyWith("working") as never) : new Promise<never>((done) => { answer = done as (v: unknown) => void; })), close: async () => {} };
    });
    sources.push(source);
    await source.start();
    wire.event(opened("iron"));
    wire.event(approval("iron", "r2"));
    answer(armyWith("idle"));
    await tick(10);
    expect(source.state().decisions.map((d) => d.requestId)).toEqual(["r2"]);
  });

  it("review: never allows an unknown request; a request claude cancelled leaves the screen", async () => {
    const m = memory(() => armyWith("working"), (c) => (c.action === "approval" ? "Claude approval request is no longer open" : undefined));
    await m.source.start();
    await expect(m.source.answer("iron", "nope", 1)).rejects.toThrow(/no open request/);
    expect(m.calls.some((c) => c.action === "approval")).toBe(false);
    m.wire().event(approval("iron", "r3"));
    await expect(m.source.answer("iron", "r3", 1)).rejects.toThrow(/no longer open/);
    expect(m.source.state().decisions).toHaveLength(0);
  });

  it("ignores events and exits after close, and close ends the office once", async () => {
    const m = memory();
    await m.source.start();
    await m.source.close(); await m.source.close();
    const after = m.source.state();
    m.wire().event(opened("iron")); m.wire().exit("post office exited (code 1)");
    await tick();
    expect(m.source.state()).toBe(after);
    expect(m.draws).toHaveLength(0);
    expect(m.closed()).toBe(1);
    await expect(m.source.interrupt("iron")).rejects.toThrow(/closed/);
  });

  it("the office exiting turns every soldier down with the exit line at once", async () => {
    const m = memory(() => armyWith("working"));
    await m.source.start();
    m.wire().event(approval("iron"));
    m.wire().exit("post office exited (code 3)");
    expect(m.draws).toHaveLength(1);
    expect(m.source.state().soldiers.map((x) => [x.life, x.reason])).toEqual([["down", "post office exited (code 3)"], ["down", "post office exited (code 3)"]]);
    expect(m.source.state().decisions).toHaveLength(0);
    await expect(m.source.send("iron", "hello")).rejects.toThrow(/closed/);
  });

  it("closes on SIGINT, then exits 130", async () => {
    const exit = vi.fn();
    const source = createSource(() => ({ request: async () => ARMY_CLOSED as never, close: async () => {} }), { sigint: true, exit });
    const count = process.listenerCount("SIGINT");
    await source.start();
    expect(process.listenerCount("SIGINT")).toBe(count + 1);
    (process.listeners("SIGINT").at(-1) as () => void)();
    await tick(10);
    expect(exit).toHaveBeenCalledWith(130);
    expect(process.listenerCount("SIGINT")).toBe(count);
  });

  it("a fixture source replays its events through the same fold", async () => {
    const source = fixtureSource(armyWith("idle"), TURN.slice(1) as OfficeEvent[], { redrawMs: 1 }); sources.push(source);
    await source.start();
    await tick(20);
    expect(source.state().costUsd).toBe(0.41);
    await expect(source.send("iron", "x")).resolves.toEqual({ ok: true });
  });
});

// A stand-in post office over the real OfficeClient: one soldier, held sends, `die` exits mid-turn.
const fakeOffice = `
const http = require("node:http");
const emit = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
let busy;
const army = () => [{ key: "iron", name: "Iron", cli: "claude", model: "sonnet", state: busy ? "working" : "idle" }];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const c = JSON.parse(body);
    const reply = (result, status = 200) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(status === 200 ? { result } : { error: result })); };
    if (c.action === "army") return reply(army());
    if (c.action === "shutdown") { reply({ ok: true }); return setTimeout(() => process.exit(0), 10); }
    if (c.action === "send") {
      if (busy) return reply("iron already has a running turn", 409);
      busy = reply; emit({ soldier: "iron", type: "text", data: "working" });
      if (c.text === "die") setTimeout(() => process.exit(3), 50);
      return;
    }
    if (c.action === "interrupt") {
      const held = busy; busy = undefined;
      emit({ soldier: "iron", type: "turn_end", data: { status: "interrupted" } });
      emit({ soldier: "iron", type: "delivery", data: { state: "interrupted", result: { status: "interrupted", text: "" } } });
      held?.({ status: "interrupted" }); return reply({ ok: true });
    }
    reply("unknown action", 400);
  });
});
if (process.argv.includes("lock")) { process.stderr.write(JSON.stringify({ error: "Error: the army is already running in this folder (pid 4242)" }) + "\\n"); process.exit(1); }
server.listen(0, "127.0.0.1", () => emit({ type: "ready", data: { url: "http://127.0.0.1:" + server.address().port } }));
process.stdin.resume();
`;
const fake = (...extra: string[]) => {
  const source = liveSource(process.cwd(), { command: { file: process.execPath, args: ["-e", fakeOffice, "--", ...extra] }, sigint: false, redrawMs: 1 });
  sources.push(source);
  return source;
};

describe("T3 live source over OfficeClient (fake command)", () => {
  it("the office exiting mid-turn rejects the send and leaves every soldier down, without hanging", async () => {
    const source = fake();
    await source.start();
    await expect(source.send("iron", "die")).rejects.toThrow();
    await vi.waitFor(() => expect(source.state().soldiers[0]).toMatchObject({ life: "down", reason: "post office exited (code 3)" }));
  }, 15_000);

  it("interrupts a turn mid-way; a second send meanwhile is refused and changes nothing", async () => {
    const source = fake();
    await source.start();
    const turn = source.send("iron", "long task");
    await vi.waitFor(() => expect(source.state().sent).toBe(1));
    await expect(source.send("iron", "again")).rejects.toThrow(/waiting|running turn/);
    expect(source.state().sent).toBe(1);
    await source.interrupt("iron");
    await expect(turn).resolves.toEqual({ status: "interrupted" });
    await vi.waitFor(() => expect(source.state().soldiers[0]?.life).toBe("idle"));
  }, 15_000);

  it("quit closes the client: close returns once the office has ended", async () => {
    const source = fake();
    await source.start();
    await source.close();
    await expect(source.send("iron", "x")).rejects.toThrow(/closed/);
  }, 15_000);

  it("a held lock gives a clear error, not a hang", async () => {
    const source = fake("lock");
    const error = await source.start().catch((e: unknown) => e as Error);
    expect(error.message).toContain(LOCK_HELD);
    expect(error.message).toContain("pid 4242");
  }, 15_000);
});
