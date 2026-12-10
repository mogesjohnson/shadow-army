import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { askTrust, escaped, readTrustAnswer, renderTrustRows, requestWithTrust, STALE_CARD, type TrustAnswer } from "./cli.js";

// Limits of this file (V9): the question is driven with fake streams and a fake post-office client.
// The post office side is tested in postOffice.trust.test.ts; no test here uses a real TTY or macOS.

const HASH_A = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const HASH_B = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const card = (hashA = HASH_A, id = `card-${hashA.slice(0, 4)}`): TrustAnswer => ({ trust: { card: id, rows: [
  { kind: "file", name: "shadow.config.json", state: "new", hash: hashA },
  { kind: "file", name: "agent.md", state: "changed", hash: HASH_B },
  { kind: "soldier", name: "Kaisel", cli: "claude", model: "opus", autonomy: "full" },
  { kind: "server", file: ".mcp.json", name: "files", target: "npx files-server" },
] } });

function terminal(typed = "") {
  const input = new PassThrough();
  let printed = "";
  const output = new Writable({ write(chunk, _encoding, done) { printed += String(chunk); done(); } });
  const client = { request: vi.fn(async (_command: Record<string, unknown>): Promise<unknown> => ({})) };
  if (typed) input.write(typed);
  return { input, output, client, printed: () => printed };
}

describe("the trust question", () => {
  it("prints each row, then asks with Not now listed first", async () => {
    const t = terminal("Not now\n");
    await askTrust(card(), t);
    const out = t.printed();
    expect(out).toContain("new     shadow.config.json  a1b2c3d4e5f6\n");
    expect(out).not.toContain(HASH_A);
    expect(out).toContain("changed agent.md  0f1e2d3c4b5a\n");
    expect(out).toContain("Kaisel \u{b7} claude \u{b7} opus \u{b7} full");
    expect(out).toContain(".mcp.json server files: npx files-server");
    expect(out.indexOf("Trust this folder's Shadow Army files?")).toBeGreaterThan(out.indexOf("Kaisel"));
    expect(out.indexOf("1. Not now")).toBeGreaterThan(out.indexOf("Trust this folder's Shadow Army files?"));
    expect(out.indexOf("2. Trust these files")).toBeGreaterThan(out.indexOf("1. Not now"));
  });

  it("accepts only the exact typed answer, and sends exactly the hashes shown", async () => {
    const t = terminal("Trust these files\n");
    await expect(askTrust(card(), t)).resolves.toEqual({ accepted: true });
    expect(t.client.request).toHaveBeenCalledTimes(1);
    expect(t.client.request).toHaveBeenCalledWith({ action: "trust", card: "card-a1b2", hashes: [HASH_A, HASH_B] });
  });

  it("accepts the answer typed with a Windows line ending", async () => {
    const t = terminal("Trust these files\r\n");
    await expect(askTrust(card(), t)).resolves.toEqual({ accepted: true });
  });

  it.each([
    ["an empty line", "\n", "empty line"],
    ["end of input", "", "input ended"],
    ["end of input after a partial answer", "Trust these files", "input ended"],
    ["Not now", "Not now\n", "Not now"],
    ["another answer", "yes\n", `"yes" is not exactly`],
    ["a near miss in lower case", "trust these files\n", `"trust these files" is not exactly`],
    ["trailing space", "Trust these files \n", "is not exactly"],
    ["trailing text", "Trust these files please\n", "is not exactly"],
    ["the option number", "2\n", `"2" is not exactly`],
  ])("accepts nothing on %s, and says why", async (_name, typed, why) => {
    const t = terminal(typed);
    if (!typed.endsWith("\n")) t.input.end();
    const decision = await askTrust(card(), t);
    expect(t.client.request).not.toHaveBeenCalled();
    expect(decision.accepted).toBe(false);
    expect(decision.accepted ? "" : decision.reason).toContain(why);
    expect(decision.accepted ? "" : decision.reason).toContain("Nothing was started");
    expect(decision.accepted ? "" : decision.reason).toContain("The army waits for you to trust this folder's Shadow Army files");
  });

  it("accepts nothing when the input ends with no data at all", async () => {
    const t = terminal();
    t.input.end();
    expect((await askTrust(card(), t)).accepted).toBe(false);
    expect(t.client.request).not.toHaveBeenCalled();
  });

  it("shows escape and bidirectional controls as placeholders in the rows and the reason", async () => {
    const t = terminal("bad\u001b[2J\u{202e}\n");
    const hostile: TrustAnswer = { trust: { card: "c1", rows: [
      { kind: "file", name: "agent.md", state: "new", hash: HASH_A },
      { kind: "soldier", name: "Ka\u001bisel", cli: "claude", model: "opu\u{202e}s\nfake", autonomy: "full" },
      { kind: "server", file: ".mcp.json", name: "x\u0007", target: "\u{2066}cmd\u{2069}" },
    ] } };
    const decision = await askTrust(hostile, t);
    const shown = t.printed() + (decision.accepted ? "" : decision.reason);
    expect(shown).not.toMatch(/[\u001b\u0007\u{202e}\u{2066}\u{2069}]/u);
    expect(t.printed()).toContain("Ka\\u{1b}isel \u{b7} claude \u{b7} opu\\u{202e}s\\u{a}fake \u{b7} full");
    expect(decision.accepted ? "" : decision.reason).toContain("bad\\u{1b}[2J\\u{202e}");
  });

  it("escapes every control and format character, and keeps each row on its own line (C3)", () => {
    const cps: number[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) if (/[\p{Cc}\p{Cf}]/u.test(String.fromCodePoint(cp))) cps.push(cp);
    // Characters outside the old hand-written ranges: soft hyphen, Arabic number signs, Mongolian vowel separator,
    // interlinear annotation, the tag characters (SEC-6, M1-AC12).
    for (const cp of [0xad, 0x600, 0x6dd, 0x70f, 0xfff9, 0xfffb, 0xe0001, 0xe0020, 0xe007f, 0x85, 0x9b]) expect(cps).toContain(cp);
    const rendered = renderTrustRows(cps.map((cp) => ({ kind: "server" as const, file: ".mcp.json", name: `a${String.fromCodePoint(cp)}b`, target: "x" })));
    expect(rendered.split("\n")).toHaveLength(cps.length);
    expect(rendered.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    expect(escaped("\t\n\u2028\u2029\u00ad\u{e0041}")).toBe("\\u{9}\\u{a}\\u{2028}\\u{2029}\\u{ad}\\u{e0041}");
  });

  it("draws the soldier policy row with its source, state, hash and changes", () => {
    const rendered = renderTrustRows([{ kind: "file" as const, name: "soldier policy", state: "new" as const, hash: "d".repeat(64), source: "/r/policy\u001b.json", changes: [{ soldier: "Tusk", cli: "agy", model: "gemini-x", change: "build added" }] }]);
    expect(rendered).toBe(`  soldier policy \u{b7} /r/policy\\u{1b}.json \u{b7} new \u{b7} ${"d".repeat(12)} \u{b7} Tusk \u{b7} agy \u{b7} gemini-x \u{b7} build added`);
  });

  it("leaves the lines after the answer in the stream", async () => {
    const t = terminal("Not now\nhello\nsecond\n");
    await askTrust(card(), t);
    expect(String(t.input.read())).toBe("hello\nsecond\n");
  });

  it("stops waiting when interrupted, and accepts nothing", async () => {
    const t = terminal();
    const abort = new AbortController();
    const asking = askTrust(card(), { ...t, signal: abort.signal });
    abort.abort();
    const decision = await asking;
    expect(decision.accepted).toBe(false);
    expect(decision.accepted ? "" : decision.reason).toContain("interrupted");
    expect(t.client.request).not.toHaveBeenCalled();
  });

  it("never accepts from an answer that the post office sent with a bad row", () => {
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [{ kind: "file", name: "agent.md", state: "trusted", hash: HASH_A }] } })).toThrow("malformed");
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [] } })).toThrow("malformed");
    expect(() => readTrustAnswer({ trust: "yes" })).toThrow("malformed");
    // #143 C4: a card with no identity, or one that isn't a short plain id, is never shown, so nothing can accept it.
    for (const id of [undefined, "", 7, "a b", "x".repeat(65)]) expect(() => readTrustAnswer({ trust: { card: id, rows: card().trust.rows } }), String(id)).toThrow("malformed");
    // C4: a card needs at least one file row, and every file hash is a full lower-case SHA-256.
    const server = { kind: "server", file: ".mcp.json", name: "files", target: "npx files-server" };
    const soldier = { kind: "soldier", name: "Kaisel", cli: "claude", model: "opus", autonomy: "full" };
    const file = (hash: unknown, extra: object = {}) => ({ kind: "file", name: "agent.md", state: "new", hash, ...extra });
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [server, soldier] } })).toThrow("malformed");
    for (const hash of ["abc", HASH_A.slice(1), `${HASH_A}0`, HASH_A.toUpperCase(), `${"g".repeat(64)}`, "", 5, undefined]) {
      expect(() => readTrustAnswer({ trust: { card: "c1", rows: [file(hash)] } }), String(hash)).toThrow("malformed");
    }
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [file(HASH_A, { name: "" })] } })).toThrow("malformed");
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [file(HASH_A), { ...server, target: "" }] } })).toThrow("malformed");
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [file(HASH_A), { ...soldier, model: 3 }] } })).toThrow("malformed");
    expect(readTrustAnswer({ trust: { card: "c1", rows: [file(HASH_A), server, soldier] } })).toBeDefined();
    expect(readTrustAnswer({ status: "completed" })).toBeUndefined();
    expect(readTrustAnswer(undefined)).toBeUndefined();
  });

  it("keeps waiting until the trust request settles, so Ctrl+C in that window ends the exchange (C8)", async () => {
    const t = terminal("Trust these files\n");
    const waits: boolean[] = [];
    let settle!: () => void;
    t.client.request.mockImplementation(() => new Promise((resolve) => { settle = () => resolve({}); }));
    const asking = askTrust(card(), { ...t, onWait: (on) => waits.push(on) });
    await vi.waitFor(() => expect(t.client.request).toHaveBeenCalledTimes(1));
    expect(waits).toEqual([true]);
    settle();
    await expect(asking).resolves.toEqual({ accepted: true });
    expect(waits).toEqual([true, false]);
  });

  it("records nothing when Ctrl+C lands as the typed answer arrives (C8)", async () => {
    const t = terminal();
    const abort = new AbortController();
    const readLine = async () => { abort.abort(); return "Trust these files"; };
    const decision = await askTrust(card(), { ...t, readLine, signal: abort.signal });
    expect(decision.accepted).toBe(false);
    expect(t.client.request).not.toHaveBeenCalled();
  });

  it("reads a gone row's hash as the post office writes it: the last trusted hash, or empty when none was recorded (F9)", async () => {
    const gone = (hash: string) => ({ kind: "file", name: "rules.md", state: "gone", hash });
    const rows = (hash: string) => ({ trust: { card: "c-gone", rows: [{ kind: "file", name: "agent.md", state: "new", hash: HASH_A }, gone(hash)] } });
    for (const hash of [HASH_B, ""]) expect(readTrustAnswer(rows(hash)), hash).toBeDefined();
    // A new or changed row never goes without its hash, and a gone row's hash is not a partial one.
    for (const state of ["new", "changed"]) expect(() => readTrustAnswer({ trust: { card: "c1", rows: [{ kind: "file", name: "agent.md", state, hash: "" }] } }), state).toThrow("malformed");
    expect(() => readTrustAnswer(rows("abc"))).toThrow("malformed");
    // The request carries the gone row's hash exactly as shown, empty included, in row order.
    for (const hash of [HASH_B, ""]) {
      const t = terminal("Trust these files\n");
      await expect(askTrust(rows(hash) as TrustAnswer, t)).resolves.toEqual({ accepted: true });
      expect(t.client.request).toHaveBeenCalledWith({ action: "trust", card: "c-gone", hashes: [HASH_A, hash] });
      expect(t.printed()).toContain("gone    rules.md");
    }
  });

  it("names only the five policy files and shows no empty text, as the mod reads a card (F9)", () => {
    const file = (extra: object) => ({ kind: "file", name: "agent.md", state: "new", hash: HASH_A, ...extra });
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [file({ name: "notes.md" })] } })).toThrow("malformed");
    expect(() => readTrustAnswer({ trust: { card: "c1", rows: [file({ soldier: "" })] } })).toThrow("malformed");
    expect(readTrustAnswer({ trust: { card: "c1", rows: [file({ soldier: "tank" })] } })).toBeDefined();
  });

  it("stops waiting even when the trust request fails, and passes the failure on", async () => {
    const t = terminal("Trust these files\n");
    const waits: boolean[] = [];
    t.client.request.mockRejectedValue(new Error("the trust record can't be written: EACCES"));
    await expect(askTrust(card(), { ...t, onWait: (on) => waits.push(on) })).rejects.toThrow("EACCES");
    expect(waits).toEqual([true, false]);
  });
});

describe("a command that gets the trust answer", () => {
  it("asks, sends the trust request, and then repeats the command", async () => {
    const t = terminal("Trust these files\n");
    t.client.request.mockResolvedValueOnce(card()).mockResolvedValueOnce({}).mockResolvedValueOnce({ opened: true });
    await expect(requestWithTrust({ action: "open", soldier: "scout" }, t)).resolves.toEqual({ done: true, result: { opened: true } });
    expect(t.client.request.mock.calls.map(([command]) => command)).toEqual([
      { action: "open", soldier: "scout" },
      { action: "trust", card: "card-a1b2", hashes: [HASH_A, HASH_B] },
      { action: "open", soldier: "scout" },
    ]);
  });

  it("starts nothing when the answer is anything else", async () => {
    const t = terminal("Not now\n");
    t.client.request.mockResolvedValueOnce(card());
    const outcome = await requestWithTrust({ action: "send", soldier: "scout", text: "go" }, t);
    expect(outcome.done).toBe(false);
    expect(t.client.request).toHaveBeenCalledTimes(1);
  });

  it("shows the card again with the new hash when a file changed after it was shown", async () => {
    const t = terminal("Trust these files\nTrust these files\n");
    const newer = "9".repeat(64);
    t.client.request.mockResolvedValueOnce(card()).mockResolvedValueOnce({}).mockResolvedValueOnce(card(newer)).mockResolvedValueOnce({}).mockResolvedValueOnce({ ok: 1 });
    await expect(requestWithTrust({ action: "open", soldier: "scout" }, t)).resolves.toEqual({ done: true, result: { ok: 1 } });
    expect(t.printed()).toContain("999999999999");
    expect(t.client.request).toHaveBeenCalledWith({ action: "trust", card: "card-9999", hashes: [newer, HASH_B] });
  });

  // The post office's own words for a card that was replaced, and for hashes that are not the card's (postOffice.ts trust()).
  const STALE = "that trust card is no longer the one waiting; nothing was accepted. Repeat the command to see the current card";
  const OTHER_HASHES = "the hashes are not the ones the trust card showed; nothing was accepted";
  const task = { action: "send", soldier: "scout", text: "write the tests" };

  it.each([STALE, OTHER_HASHES])("keeps the task when the post office refuses a stale card, and sends it once the fresh card is answered (F8): %s", async (refusal) => {
    const t = terminal("Trust these files\nTrust these files\n");
    const newer = "9".repeat(64);
    t.client.request.mockResolvedValueOnce(card()).mockRejectedValueOnce(new Error(refusal)).mockResolvedValueOnce(card(newer))
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ status: "completed" });
    await expect(requestWithTrust(task, t)).resolves.toEqual({ done: true, result: { status: "completed" } });
    expect(t.client.request.mock.calls.map(([command]) => command)).toEqual([
      task, { action: "trust", card: "card-a1b2", hashes: [HASH_A, HASH_B] },
      task, { action: "trust", card: "card-9999", hashes: [newer, HASH_B] }, task,
    ]);
    // Both cards were shown and each needed its own typed answer; the second was not accepted on the first one's.
    expect(t.printed().split("Trust this folder's Shadow Army files?").length - 1).toBe(2);
    expect(t.printed()).toContain("replaced");
  });

  it("does not accept the fresh card from the answer given to the stale one (F8)", async () => {
    const t = terminal("Trust these files\nNot now\n");
    t.client.request.mockResolvedValueOnce(card()).mockRejectedValueOnce(new Error(STALE)).mockResolvedValueOnce(card("9".repeat(64)));
    const outcome = await requestWithTrust(task, t);
    expect(outcome).toMatchObject({ done: false });
    expect(t.client.request.mock.calls.map(([command]) => command.action)).toEqual(["send", "trust", "send"]);
  });

  it("stops and says the task was not sent when the post office refuses the same card again (F8)", async () => {
    const t = terminal("Trust these files\n".repeat(3));
    t.client.request.mockImplementation(async (command) => { if (command.action === "trust") throw new Error(STALE); return card(); });
    const outcome = await requestWithTrust(task, t);
    expect(outcome).toMatchObject({ done: false, reason: expect.stringMatching(/Nothing was started.*not sent/s) });
    expect(t.client.request.mock.calls.filter(([command]) => command.action === "trust")).toHaveLength(1);
  });

  it("gives up with the task unsent after five refused cards, each a new one (F8)", async () => {
    const t = terminal("Trust these files\n".repeat(7));
    let n = 0;
    t.client.request.mockImplementation(async (command) => { if (command.action === "trust") throw new Error(STALE); return card((++n).toString(16).repeat(64).slice(0, 64)); });
    const outcome = await requestWithTrust(task, t);
    expect(outcome).toMatchObject({ done: false, reason: expect.stringContaining("Nothing was started") });
    expect(t.client.request.mock.calls.filter(([command]) => command.action === "send")).toHaveLength(6);
  });

  it("does not show the fresh card once interrupted after a stale refusal (F8)", async () => {
    const t = terminal("Trust these files\n");
    const abort = new AbortController();
    t.client.request.mockImplementation(async (command) => { if (command.action === "trust") { abort.abort(); throw new Error(STALE); } return card(); });
    const outcome = await requestWithTrust(task, { ...t, signal: abort.signal });
    expect(outcome).toMatchObject({ done: false, reason: expect.stringContaining("interrupted") });
    expect(t.client.request.mock.calls.map(([command]) => command.action)).toEqual(["send", "trust"]);
  });

  it("matches the two refusals the post office's trust() throws, read from its source (F8)", () => {
    const source = readFileSync(new URL("./postOffice.ts", import.meta.url), "utf8");
    for (const refusal of [STALE, OTHER_HASHES]) {
      expect(source, refusal).toContain(refusal.split(";")[0]);
      expect(refusal).toMatch(STALE_CARD);
    }
  });

  it("passes the failure on when the repeated command cannot reach the post office after a stale refusal (F8)", async () => {
    const t = terminal("Trust these files\n".repeat(2));
    t.client.request.mockResolvedValueOnce(card()).mockRejectedValueOnce(new Error(STALE)).mockRejectedValueOnce(new Error("post office ended: exit 1"));
    await expect(requestWithTrust(task, t)).rejects.toThrow("post office ended");
    expect(t.client.request.mock.calls.map(([command]) => command.action)).toEqual(["send", "trust", "send"]);
  });

  it("asks no card and sends no trust request when Ctrl+C lands while the repeated command is in flight (F8)", async () => {
    const t = terminal("Trust these files\n".repeat(2));
    const abort = new AbortController();
    let sends = 0;
    t.client.request.mockImplementation(async (command) => {
      if (command.action === "trust") throw new Error(STALE);
      if (++sends === 2) abort.abort();
      return card(sends === 1 ? HASH_A : "9".repeat(64));
    });
    const outcome = await requestWithTrust(task, { ...t, signal: abort.signal });
    expect(outcome).toMatchObject({ done: false });
    expect(t.client.request.mock.calls.filter(([command]) => command.action === "trust")).toHaveLength(1);
    expect(t.printed().split("Trust this folder's Shadow Army files?").length - 1).toBe(2);
  });

  it("passes any other failure of the trust request on, instead of asking again (F8)", async () => {
    const t = terminal("Trust these files\n".repeat(2));
    t.client.request.mockResolvedValueOnce(card()).mockRejectedValueOnce(new Error("the trust record can't be written: EACCES"));
    await expect(requestWithTrust(task, t)).rejects.toThrow("EACCES");
    expect(t.client.request).toHaveBeenCalledTimes(2);
  });

  it("gives up after five cards that each go stale, but repeats the command after the fifth accepted card (C5)", async () => {
    const t = terminal("Trust these files\n".repeat(6));
    t.client.request.mockImplementation(async (command) => command.action === "trust" ? {} : card());
    const outcome = await requestWithTrust({ action: "open", soldier: "scout" }, t);
    expect(outcome.done).toBe(false);
    expect(t.client.request.mock.calls.filter(([command]) => command.action === "trust")).toHaveLength(5);
    expect(t.client.request.mock.calls.filter(([command]) => command.action === "open")).toHaveLength(6);
    expect(t.client.request.mock.calls.at(-1)![0]).toEqual({ action: "open", soldier: "scout" });
    expect(t.printed().split("Trust this folder's Shadow Army files?").length - 1).toBe(5);
  });

  it("completes the command when the repeat after the fifth accepted card is clean (C5)", async () => {
    const t = terminal("Trust these files\n".repeat(5));
    let opens = 0;
    t.client.request.mockImplementation(async (command) => command.action === "trust" ? {} : ++opens <= 5 ? card() : { opened: true });
    await expect(requestWithTrust({ action: "open", soldier: "scout" }, t)).resolves.toEqual({ done: true, result: { opened: true } });
  });

  it("does not repeat the command once interrupted after an accepted answer (C2)", async () => {
    const t = terminal("Trust these files\n");
    const abort = new AbortController();
    t.client.request.mockImplementation(async (command) => { if (command.action === "trust") abort.abort(); return command.action === "trust" ? {} : card(); });
    const outcome = await requestWithTrust({ action: "open", soldier: "scout" }, { ...t, signal: abort.signal });
    expect(outcome.done).toBe(false);
    expect(t.client.request.mock.calls.map(([command]) => command.action)).toEqual(["open", "trust"]);
  });

  it("accepts nothing, instead of waiting, when the input had already ended before the card (C2)", async () => {
    const t = terminal();
    t.input.end(); t.input.resume();
    await once(t.input, "end");
    await new Promise((resolve) => setImmediate(resolve));
    t.client.request.mockResolvedValueOnce(card());
    const outcome = await requestWithTrust({ action: "open", soldier: "scout" }, t);
    expect(outcome.done).toBe(false);
    expect(t.client.request).toHaveBeenCalledTimes(1);
  });

  it("accepts nothing on a second card when the input ended after the first answer (C2)", async () => {
    const t = terminal("Trust these files\n");
    t.input.end();
    t.client.request.mockImplementation(async (command) => command.action === "trust" ? { } : card());
    const outcome = await requestWithTrust({ action: "open", soldier: "scout" }, t);
    expect(outcome.done).toBe(false);
    expect(t.client.request.mock.calls.filter(([command]) => command.action === "trust")).toHaveLength(1);
  });
});
