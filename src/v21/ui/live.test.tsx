import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, renderToString } from "ink";
import type { OfficeEvent } from "../../v2/postOffice.js";
import { Live } from "../shadow.js";
import { approval, armyWith, delivery, opened } from "../live/events.fixture.js";
import { LOCK_HELD, createSource, type Office, type Wire } from "../live/source.js";
import { HINT, openLive, type LiveModel } from "../live/useLive.js";

const tick = (ms = 80) => new Promise((done) => setTimeout(done, ms));
const models: LiveModel[] = [];
afterEach(async () => { await Promise.all(models.splice(0).map((m) => m.close())); });

/** A model over an in-memory office: records commands, answers army from `army`, refuses what `refuse` names. */
function memory(refuse?: (c: Record<string, unknown>) => string | undefined, army: () => unknown = () => armyWith("working"), answer?: (c: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = [];
  let wire!: Wire;
  let closed = 0;
  const model = openLive((tap) => createSource((w) => {
    wire = w;
    const office: Office = {
      request: async (c) => { calls.push(c); const no = refuse?.(c); if (no) throw new Error(no); return (c.action === "army" ? army() : answer?.(c) ?? { ok: true }) as never; },
      close: async () => { closed++; },
    };
    return office;
  }, { now: () => "12:00:00", tap }), () => 1_000_000);
  models.push(model);
  return { model, calls, send: (e: OfficeEvent) => wire.event(e), exit: (line: string) => wire.exit(line), closed: () => closed };
}
const cmd = (calls: Record<string, unknown>[], action: string) => calls.filter((c) => c.action === action);

describe("T4 live app model", () => {
  it("pins an approval from the office, and answering 1 sends claude's native answer and drops the pin", async () => {
    const m = memory();
    await m.model.start();
    m.send(opened("iron")); m.send(approval("iron", "r1"));
    expect(m.model.scene(110).scene.pinned).toMatchObject({ soldier: "iron", command: "npm run lint -- --fix" });
    expect(await m.model.answer(1)).toBeUndefined();
    expect(cmd(m.calls, "approval")).toEqual([{ action: "approval", soldier: "iron", requestId: "r1", response: { behavior: "allow", updatedInput: { command: "npm run lint -- --fix" } } }]);
    expect(m.model.scene(110).scene.pinned).toBeUndefined();
    expect(m.model.scene(110).view.decisions).toHaveLength(0);
  });

  it("review 202 C4: a question Claude cancelled (no event) leaves the pin when its answer is refused as no longer open", async () => {
    const m = memory((c) => (c.action === "approval" ? "request r1 is no longer open" : undefined));
    await m.model.start();
    m.send(opened("iron")); m.send(approval("iron", "r1"));
    // Not a failure: no "could not answer" notice, the key hint stays, and the board no longer lists the question.
    expect(await m.model.answer(3)).toBeUndefined();
    const { view, scene } = m.model.scene(110);
    expect(scene.pinned).toBeUndefined();
    expect(scene.hint).toBe(HINT);
    expect(view.decisions).toHaveLength(0);
  });

  it("another refusal keeps the pin and says why in the hint", async () => {
    const m = memory((c) => (c.action === "approval" ? "the post office is busy" : undefined));
    await m.model.start();
    m.send(opened("iron")); m.send(approval("iron", "r1"));
    expect(await m.model.answer(1)).toMatch(/busy/);
    const { scene } = m.model.scene(110);
    expect(scene.pinned).toBeDefined();
    expect(scene.hint).toMatch(/could not answer/);
  });

  it("stop interrupts the working soldier, shows interrupted, and keeps the queue (no other command)", async () => {
    const m = memory();
    await m.model.start();
    m.send(opened("iron")); m.send({ soldier: "iron", type: "text", data: "working" });
    expect(await m.model.stop()).toBe("stopped iron");
    expect(cmd(m.calls, "interrupt")).toEqual([{ action: "interrupt", soldier: "iron" }]);
    m.send(delivery("iron", undefined, "interrupted"));
    expect(m.model.scene(110).scene.messages.map((x) => x.text).join("\n")).toMatch(/interrupted/);
    expect(m.calls.filter((c) => c.action !== "army" && c.action !== "interrupt")).toEqual([]);
  });

  it("review: with two soldiers working and none pinned, stop guesses none; a pinned one is stopped", async () => {
    const m = memory(undefined, () => [...armyWith("working"), { ...armyWith("working")[0]!, key: "kaisel", name: "Kaisel" }]);
    await m.model.start();
    expect(await m.model.stop()).toMatch(/2 soldiers are working/);
    expect(cmd(m.calls, "interrupt")).toHaveLength(0);
    m.send(opened("kaisel")); m.send(approval("kaisel", "r2"));
    expect(await m.model.stop()).toMatch(/stopped kaisel/);
    expect(cmd(m.calls, "interrupt")).toEqual([{ action: "interrupt", soldier: "kaisel" }]);
  });

  /** Review 299 C1: a turn that ends (turn_end) and is then held by PO-8 for the work it started. */
  const hold = (m: ReturnType<typeof memory>, soldier: string) => {
    m.send({ soldier, type: "text", data: "starting the dev server" });
    m.send({ soldier, type: "turn_end", data: { status: "completed" } });
    m.send({ soldier, type: "background_work", data: { tasks: [], processes: [{ pid: 7 }], line: "◐ 1 process still running" } });
  };
  it("review 299 C1: s stops the one held soldier, and the board shows it working until delivery", async () => {
    const m = memory(undefined, () => armyWith("idle"));
    await m.model.start();
    m.send(opened("iron")); await tick();
    hold(m, "iron");
    expect(m.model.scene(110).scene.cards.iron!.note?.text).toMatch(/held · s stops/);
    expect(m.model.scene(110).view.soldiers[0]!.state).toBe("work");
    expect(await m.model.stop()).toBe("stopped iron");
    expect(cmd(m.calls, "interrupt")).toEqual([{ action: "interrupt", soldier: "iron" }]);
    m.send({ soldier: "iron", type: "background_work", data: { ended: true, joined: [] } });
    m.send(delivery("iron", undefined, "interrupted"));
    expect(m.model.scene(110).view.soldiers[0]!.state).toBe("idle");
    // A hold the office's exit leaves on the card is not stopped.
    hold(m, "iron"); m.exit("post office exited (code 1)");
    expect(await m.model.stop()).toMatch(/no soldier is working/);
    expect(cmd(m.calls, "interrupt")).toHaveLength(1);
  });

  it("review 299 C1: with one soldier held and another working, s stops only the held one", async () => {
    const m = memory(undefined, () => armyWith("idle", "idle"));
    await m.model.start();
    m.send(opened("iron")); m.send(opened("igris")); await tick();
    m.send({ soldier: "igris", type: "text", data: "reading the tests" });
    hold(m, "iron");
    expect(await m.model.stop()).toBe("stopped iron");
    expect(cmd(m.calls, "interrupt")).toEqual([{ action: "interrupt", soldier: "iron" }]);
  });

  it("review 299 C1: a held soldier and another's pinned question, or two held, stop none", async () => {
    const m = memory(undefined, () => armyWith("idle", "idle"));
    await m.model.start();
    m.send(opened("iron")); m.send(opened("igris")); await tick();
    hold(m, "iron"); m.send(approval("igris", "r2"));
    expect(await m.model.stop()).toMatch(/iron is held and igris is pinned/);
    m.send(delivery("igris")); hold(m, "igris");
    expect(await m.model.stop()).toMatch(/2 soldiers are held/);
    expect(cmd(m.calls, "interrupt")).toHaveLength(0);
  });

  it("stop with nobody working, or refused, says so and sends nothing more", async () => {
    const idle = memory(undefined, () => armyWith("idle"));
    await idle.model.start();
    expect(await idle.model.stop()).toMatch(/no soldier is working/);
    expect(cmd(idle.calls, "interrupt")).toHaveLength(0);
    const refused = memory((c) => (c.action === "interrupt" ? "iron has no running turn" : undefined));
    await refused.model.start();
    expect(await refused.model.stop()).toMatch(/no running turn/);
    expect(refused.model.scene(110).scene.hint).toMatch(/could not stop iron/);
  });

  it("the office exiting mid-turn marks every soldier down and drops the pin", async () => {
    const m = memory();
    await m.model.start();
    m.send(opened("iron")); m.send(approval("iron", "r1"));
    m.exit("post office exited (code 1)");
    const { view, scene } = m.model.scene(110);
    expect(scene.pinned).toBeUndefined();
    expect(view.soldiers.every((s) => s.state === "down" || s.state === "off")).toBe(true);
    expect(view.soldiers[0]!.task).toMatch(/post office exited/);
    expect(scene.cards.iron).toMatchObject({ note: { tone: "dn" } });
    expect(scene.cards.iron!.elapsed).toBeUndefined();
  });

  it("a held office rejects start with the lock-held message", async () => {
    const model = openLive((tap) => createSource(() => ({ request: async () => { throw new Error("the post office is already running here"); }, close: async () => {} }), { tap }));
    models.push(model);
    await expect(model.start()).rejects.toThrow(LOCK_HELD);
  });

  it("close ends the office once and later events change nothing", async () => {
    const m = memory(undefined, () => armyWith("idle"));
    await m.model.start();
    await m.model.close(); await m.model.close();
    expect(m.closed()).toBe(1);
    m.send(opened("iron"));
    expect(m.model.scene(110).view.soldiers.map((s) => s.state)).not.toContain("work");
  });
});

describe("T4 live app screen", () => {
  const frame = (m: LiveModel) => stripVTControlCharacters(renderToString(<Live model={m} size={{ columns: 110, rows: 30 }} />, { columns: 110 }));

  it("draws the office's soldiers and the pinned command, not the fixture roster", async () => {
    const m = memory();
    await m.model.start();
    m.send(opened("iron")); m.send(approval("iron", "r1"));
    const text = frame(m.model);
    expect(text).toContain("Iron");
    expect(text).toContain("npm run lint -- --fix");
    expect(text).not.toContain("Kaisel");
  });

  it("keys: 1 answers the pinned decision, s stops, q quits and the terminal is released", async () => {
    const m = memory();
    await m.model.start();
    m.send(opened("iron")); m.send(approval("iron", "r1"));
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn() });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 110, rows: 30 });
    stdout.resume();
    const app = render(<Live model={m.model} />, { stdin: stdin as never, stdout: stdout as never, exitOnCtrlC: false, patchConsole: false });
    await tick();
    stdin.write("1"); await tick(300);
    expect(cmd(m.calls, "approval")).toHaveLength(1);
    stdin.write("s"); await tick();
    expect(cmd(m.calls, "interrupt")).toEqual([{ action: "interrupt", soldier: "iron" }]);
    // The fixture replay screen never answers or stops the real office.
    m.send(approval("iron", "r2"));
    stdin.write("r"); await tick();
    stdin.write("1"); await tick(300);
    stdin.write("s"); await tick(300);
    expect(cmd(m.calls, "approval")).toHaveLength(1);
    expect(cmd(m.calls, "interrupt")).toHaveLength(1);
    stdin.write("q");
    await app.waitUntilExit();
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
  });
});

describe("review 206 C3: a notice lasts until the next key", () => {
  it("dismiss brings the key hint back; with no notice it changes nothing", async () => {
    const m = memory(undefined, () => armyWith("idle"));
    await m.model.start();
    m.model.dismiss();
    expect(m.model.scene(110).scene.hint).toBe(HINT);
    await m.model.stop();
    expect(m.model.scene(110).scene.hint).toMatch(/no soldier is working/);
    m.model.dismiss();
    expect(m.model.scene(110).scene.hint).toBe(HINT);
  });
  it("any key in the app dismisses it", async () => {
    const m = memory();
    await m.model.start();
    const dismiss = vi.spyOn(m.model, "dismiss");
    const { stdin, stdout, app } = mount(m.model);
    await tick();
    stdin.write("x"); await tick(300);
    expect(dismiss).toHaveBeenCalled();
    stdin.write("q");
    await app.waitUntilExit();
    void stdout;
  });
});

function mount(model: LiveModel, columns = 110) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 30 });
  const out = { text: "" };
  stdout.on("data", (b: Buffer) => { out.text += b.toString(); });
  const app = render(<Live model={model} />, { stdin: stdin as never, stdout: stdout as never, exitOnCtrlC: false, patchConsole: false });
  return { stdin, stdout, app, out };
}

describe("T5 summary and ledger screens", () => {
  it("t shows the last delivery's summary and write, t again the ledger, esc leaves; keys 1 and s do nothing there", async () => {
    const m = memory();
    await m.model.start();
    m.send(opened("iron"));
    m.send({ soldier: "iron", type: "text", data: "working" });
    m.send(delivery("iron", { inputTokens: 1200, outputTokens: 340, costUsd: 0.41, raw: {} }));
    const { stdin, app, out } = mount(m.model);
    await tick();
    stdin.write("t"); await tick(300);
    const summary = stripVTControlCharacters(out.text);
    expect(summary).toContain("toggle added");
    expect(summary).not.toContain("Kaisel");
    stdin.write("t"); await tick(300);
    expect(stripVTControlCharacters(out.text)).toContain("$0.41");
    stdin.write("1"); await tick(300);
    stdin.write("s"); await tick(300);
    expect(cmd(m.calls, "approval")).toHaveLength(0);
    expect(cmd(m.calls, "interrupt")).toHaveLength(0);
    stdin.write("q");
    await app.waitUntilExit();
  });
  it("before any delivery the summary says none has come back", async () => {
    const m = memory();
    await m.model.start();
    const { stdin, app, out } = mount(m.model);
    await tick();
    stdin.write("t"); await tick(300);
    expect(stripVTControlCharacters(out.text)).toContain("no answer has come back yet");
    stdin.write("q");
    await app.waitUntilExit();
  });
});

describe("SES-4 handoff card keys (M4-AC2)", () => {
  it("the hint names the ready card; e edits its summary as one line and enter sends it; a accepts; g keeps going", async () => {
    const view = { state: "handoff ready", summary: "working on: x\ndone: y", held: 1, choices: ["accept", "edit", "keep going"] };
    const m = memory(undefined, () => armyWith("idle"), (c) => (c.action === "handoff" ? view : undefined));
    await m.model.start();
    m.send(opened("iron"));
    m.send({ soldier: "iron", type: "handoff", data: { state: "preparing handoff" } });
    m.send({ soldier: "iron", type: "handoff", data: { state: "handoff ready" } });
    expect(m.model.scene(110).scene.hint).toBe(`iron's handoff: a accept · e edit · g keep going · ${HINT}`);
    const { stdin, app, out } = mount(m.model);
    await tick();
    stdin.write("e"); await tick(300);
    expect(stripVTControlCharacters(out.text)).toContain("edit iron's summary");
    for (const key of ["\x7f", "!"]) { stdin.write(key); await tick(); }
    stdin.write("\r"); await tick(300);
    expect(cmd(m.calls, "handoff_choice")).toEqual([{ action: "handoff_choice", soldier: "iron", choice: "edit", summary: "working on: x\ndone: !" }]);
    stdin.write("a"); await tick(300);
    stdin.write("g"); await tick(300);
    expect(cmd(m.calls, "handoff_choice").slice(1).map((c) => c.choice)).toEqual(["accept", "keep going"]);
    stdin.write("q");
    await app.waitUntilExit();
  });
  it("the edit line shows the CLI's control characters as text but sends the raw summary back (review 315 C2)", async () => {
    const view = { state: "handoff ready", summary: "done:\tx \u001b[31mred\nopen: none", held: 0, choices: ["accept", "edit", "keep going"] };
    const m = memory(undefined, () => armyWith("idle"), (c) => (c.action === "handoff" ? view : undefined));
    await m.model.start();
    m.send(opened("iron"));
    m.send({ soldier: "iron", type: "handoff", data: { state: "handoff ready" } });
    expect(await m.model.startEdit()).toEqual({ soldier: "iron", text: "done:\tx \u001b[31mred ⏎ open: none" });
    const { stdin, app, out } = mount(m.model, 200);
    await tick();
    stdin.write("e"); await tick(300);
    expect(out.text).not.toContain("\u001b[31mred");
    expect(stripVTControlCharacters(out.text)).toContain("done:<U+0009>x <U+001B>[31mred");
    stdin.write("!"); await tick();
    stdin.write("\r"); await tick(300);
    expect(cmd(m.calls, "handoff_choice")).toEqual([{ action: "handoff_choice", soldier: "iron", choice: "edit", summary: "done:\tx \u001b[31mred\nopen: none!" }]);
    stdin.write("q");
    await app.waitUntilExit();
  });
  it("a refused choice says why, and the card stays", async () => {
    const m = memory((c) => (c.action === "handoff_choice" ? "iron's handoff has no summary (stopped); edit it or keep going" : undefined), () => armyWith("idle"));
    await m.model.start();
    m.send(opened("iron"));
    m.send({ soldier: "iron", type: "handoff", data: { state: "handoff ready", reason: "stopped" } });
    expect(await m.model.handoff("accept")).toMatch(/could not accept iron's handoff: .*no summary/);
    expect(m.model.scene(110).view.soldiers[0]!.state).toBe("ready");
  });
});
