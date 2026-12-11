import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, renderToString } from "ink";
import type { OfficeEvent } from "../../v2/postOffice.js";
import { Live } from "../shadow.js";
import { TRUST, TRUST_ROWS, armyWith, trustAccepted, trustCard } from "../live/events.fixture.js";
import { createSource, type Office, type Wire } from "../live/source.js";
import { openLive, type LiveModel } from "../live/useLive.js";
import { rowWidth } from "./layout.js";
import { trustRows } from "./trustRows.js";

const tick = (ms = 80) => new Promise((done) => setTimeout(done, ms));
const models: LiveModel[] = [];
afterEach(async () => { await Promise.all(models.splice(0).map((m) => m.close())); });

function memory(army: () => unknown, refuse?: (c: Record<string, unknown>) => string | undefined) {
  const calls: Record<string, unknown>[] = [];
  let wire!: Wire;
  const model = openLive((tap) => createSource((w) => {
    wire = w;
    return { request: async (c) => { calls.push(c); const no = refuse?.(c); if (no) throw new Error(no); return (c.action === "army" ? army() : { ok: true }) as never; }, close: async () => {} } as Office;
  }, { now: () => "12:00:00", tap }), () => 1_000_000);
  models.push(model);
  return { model, calls, send: (e: OfficeEvent) => wire.event(e), exit: (line: string) => wire.exit(line) };
}
const frame = (m: LiveModel, columns: number, rows = 30) => stripVTControlCharacters(renderToString(<Live model={m} size={{ columns, rows }} />, { columns }));
const TYPED = "Trust these files";

describe("w418 trust card frames", () => {
  for (const columns of [144, 110, 80]) {
    it(`shows "waiting for trust", the rows and the question at ${columns} columns, no row wider than the screen`, async () => {
      const m = memory(() => TRUST);
      await m.model.start();
      const text = frame(m.model, columns);
      expect(text).toContain("waiting for trust");
      expect(text).toContain("shadow.config.json");
      expect(text).toContain("orchestratorDelegate.md");
      expect(text).toContain("Trust this folder's Shadow Army files?");
      expect(text).toContain("> ▌");
      for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(columns);
    });
  }
  it("rows fill the screen exactly, keep the question when the height is short, and escape controls from a file name", () => {
    const rows = [{ kind: "file", name: "x\u001b[2Jy\u202e", state: "new", hash: "c".repeat(64) }, ...TRUST_ROWS] as never;
    const out = trustRows(80, { rows, typed: "Tr\u001b", hint: "h" }, 12);
    expect(out).toHaveLength(12);
    expect(out.every((r) => rowWidth(r) === 80)).toBe(true);
    const text = out.map((r) => r.map((s) => s.text).join("")).join("\n");
    expect(text).not.toMatch(/[\u001b\u202e]/);
    expect(text).toContain("\\u{1b}");
    expect(text).toContain("> Tr\\u{1b}▌");
    expect(text).toMatch(/… \d+ more/);
  });
});

describe("w418 trust card in the app", () => {
  it("draws the soldier policy row with its source, state, hash and build added", () => {
    const out = trustRows(120, { rows: [{ kind: "file" as const, name: "soldier policy", state: "new" as const, hash: "d".repeat(64), source: "/r/policy\u001b.json", changes: [{ soldier: "Tusk", cli: "agy", model: "gemini-x", change: "build added" }] }] as never, typed: "", hint: "h" }, 14).map((r) => r.map((s) => s.text).join(""));
    expect(out.some((l) => l.includes(`soldier policy \u{b7} /r/policy\\u{1b}.json \u{b7} new \u{b7} ${"d".repeat(12)} \u{b7} Tusk \u{b7} agy \u{b7} gemini-x \u{b7} build added`))).toBe(true);
  });

  it("the card is shown instead of an empty army and army() is asked once, not in a loop", async () => {
    const m = memory(() => TRUST);
    await m.model.start();
    m.send({ soldier: "iron", type: "opened", data: { session: "s", cwd: "/w" } });
    await tick(200);
    expect(m.calls.filter((c) => c.action === "army")).toHaveLength(1);
    expect(m.model.trust()?.rows).toEqual(TRUST_ROWS);
  });

  it("only the exact typed line sends the office's trust request; the army is asked once after", async () => {
    let trusted = false;
    const m = memory(() => (trusted ? armyWith("idle") : TRUST), (c) => { if (c.action === "trust") trusted = true; return undefined; });
    await m.model.start();
    expect(await m.model.answerTrust("trust these files")).toMatch(/not exactly/);
    expect(await m.model.answerTrust("")).toMatch(/empty line/);
    expect(m.calls.some((c) => c.action === "trust")).toBe(false);
    expect(await m.model.answerTrust(TYPED)).toBeUndefined();
    expect(m.calls.filter((c) => c.action === "trust")).toEqual([{ action: "trust", card: "card-1", hashes: ["a".repeat(64), "b".repeat(64)] }]);
    m.send(trustAccepted());
    await tick(200);
    expect(m.calls.filter((c) => c.action === "army")).toHaveLength(2);
    expect(m.model.trust()).toBeUndefined();
    expect(m.model.scene(110).view.soldiers.map((s) => s.name)).toContain("Iron");
  });

  it("a refused store keeps the card and says why", async () => {
    const m = memory(() => TRUST, (c) => (c.action === "trust" ? "nothing was accepted: the trust store can't be trusted" : undefined));
    await m.model.start();
    expect(await m.model.answerTrust(TYPED)).toMatch(/could not trust: .*trust store/);
    expect(m.model.trust()?.hint).toMatch(/could not trust/);
    expect(m.model.trust()?.rows).toEqual(TRUST_ROWS);
  });

  it("a stale card after an office restart is replaced by the current one", async () => {
    let card = "card-1";
    const m = memory(() => ({ trust: { card, rows: TRUST_ROWS } }), (c) => { if (c.action === "trust") { card = "card-2"; return "that trust card is no longer the one waiting; nothing was accepted"; } return undefined; });
    await m.model.start();
    expect(await m.model.answerTrust(TYPED)).toMatch(/no longer the one waiting/);
    await tick(200);
    expect(await m.model.answerTrust(TYPED)).toMatch(/no longer/); // the second answer names card-2 and is refused again by this stub
    expect(m.calls.filter((c) => c.action === "trust").map((c) => c.card)).toEqual(["card-1", "card-2"]);
  });

  it("the office exiting with the card open ends the card and says so", async () => {
    const m = memory(() => TRUST);
    await m.model.start();
    m.exit("post office exited (code 1)");
    expect(m.model.trust()).toBeUndefined();
    expect(m.model.scene(110).scene.hint).toMatch(/post office exited/);
    expect(await m.model.answerTrust(TYPED)).toBeUndefined();
  });

  it("a trust_card event from the office raises the card without an army answer for it", async () => {
    const m = memory(() => armyWith("closed"));
    await m.model.start();
    expect(m.model.trust()).toBeUndefined();
    m.send(trustCard("card-7"));
    expect(m.model.trust()?.rows).toEqual(TRUST_ROWS);
  });
});

describe("w418 trust card keys", () => {
  function mount(model: LiveModel) {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn() });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 110, rows: 30 });
    stdout.resume();
    const app = render(<Live model={model} />, { stdin: stdin as never, stdout: stdout as never, exitOnCtrlC: false, patchConsole: false });
    return { stdin, app };
  }
  it("typing the line and enter sends the trust request; 1-3, s and t never reach the army's keys", async () => {
    const m = memory(() => TRUST);
    await m.model.start();
    const { stdin, app } = mount(m.model);
    await tick();
    for (const k of ["1", "s", "t", "x"]) { stdin.write(k); await tick(30); }
    for (let i = 0; i < 4; i++) { stdin.write("\x7f"); await tick(30); } // backspace, one key per write
    expect(m.calls.some((c) => c.action === "trust" || c.action === "interrupt" || c.action === "approval")).toBe(false);
    stdin.write(TYPED); await tick(60);
    stdin.write("\r"); await tick(200);
    expect(m.calls.filter((c) => c.action === "trust")).toHaveLength(1);
    stdin.write("\x03");
    await app.waitUntilExit();
  });
  it("a typo and enter sends nothing; q with an empty line quits and accepts nothing", async () => {
    const m = memory(() => TRUST);
    await m.model.start();
    const { stdin, app } = mount(m.model);
    await tick();
    stdin.write("Trust these file"); await tick(60);
    stdin.write("\r"); await tick(200);
    expect(m.calls.some((c) => c.action === "trust")).toBe(false);
    stdin.write("q");
    await app.waitUntilExit();
    expect(m.calls.some((c) => c.action === "trust")).toBe(false);
  });

  it("marks a grok soldier's row untested and leaves the others", () => {
    const row = (cli: string) => trustRows(100, { rows: [{ kind: "soldier", name: "Beru", cli, model: "m", autonomy: "auto" }] as never, typed: "", hint: "h" }, 12).map((r) => r.map((x) => x.text).join("")).join("\n");
    expect(row("grok")).toContain("Beru · grok: untested · m · auto");
    expect(row("claude")).not.toContain("untested");
  });

  it("keeps the whole label and the question at 44 columns, cutting the model and the name before the label", () => {
    const rows = (name: string) => trustRows(44, { rows: [{ kind: "soldier", name, cli: "grok", model: "grok-4.7", autonomy: "full" }] as never, typed: "", hint: "h" }, 14).map((r) => r.map((x) => x.text).join("").trimEnd());
    expect(rows("Beru").find((l) => l.includes("Beru"))).toBe("   Beru · grok: untested · grok-4.7 · full");
    const long = rows("B".repeat(60));
    expect(long.filter((l) => l.includes("grok: untested"))).toHaveLength(1);
    expect(long.join("\n")).toContain("Trust this folder's Shadow Army files?");
  });
});
