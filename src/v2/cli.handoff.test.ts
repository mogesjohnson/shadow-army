import { PassThrough } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLiveCommand, renderHandoff } from "./cli.js";

// Limits of this file (V9): `sa live` runs against a fake stdin and a fake OfficeClient that holds a send the way the
// post office does past the handoff line (SES-4). No real post office or soldier, no real TTY, no macOS.
type Event = { soldier?: string; type: string; data: unknown };
const fake = vi.hoisted(() => ({ request: vi.fn<(command: Record<string, unknown>) => Promise<unknown>>(), close: vi.fn(async () => {}), options: [] as Record<string, unknown>[], onEvent: undefined as ((event: Event) => void) | undefined }));
vi.mock("./client.js", () => ({ OfficeClient: class {
  request = fake.request; close = fake.close;
  constructor(options: Record<string, unknown> & { onEvent?: (event: Event) => void }) { fake.options.push(options); fake.onEvent = options.onEvent; }
} }));

const DONE = { status: "completed", text: "all done", refusal: false };
const SUMMARY = "working on: the parser\nfiles: src/\u001b[31mred.ts";
const READY = { state: "handoff ready", summary: SUMMARY, held: 1, choices: ["accept", "edit", "keep going"] };

let stdin: PassThrough;
let logs: string[];
let errors: string[];
const realStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
const originalExitCode = process.exitCode;
beforeEach(() => {
  stdin = new PassThrough(); logs = []; errors = []; fake.options = [];
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
});
afterEach(() => {
  Object.defineProperty(process, "stdin", realStdin);
  process.exitCode = originalExitCode;
  vi.restoreAllMocks(); fake.request.mockReset(); fake.close.mockClear();
});

const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const commands = () => fake.request.mock.calls.map(([command]) => command);
const run = (...args: string[]) => { const program = new Command(); registerLiveCommand(program); return program.parseAsync(["node", "sa", "live", ...args]); };
/** The post office past the line: the send waits until the card is answered, as `heldForHandoff` makes it. */
function heldOffice() {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  fake.request.mockImplementation(async (command) => {
    if (command.action === "send") { await held; return DONE; }
    if (command.action === "handoff") return READY;
    if (command.action === "handoff_choice") { release(); return command.choice === "accept" || command.choice === "edit" ? { session: "fresh" } : { ok: true }; }
    return {};
  });
}
const type = (line: string) => stdin.write(`${line}\n`);

describe("sa live answers the SES-4 handoff card", () => {
  it("asks for the hold only in the interactive form, which can answer a card", async () => {
    fake.request.mockImplementation(async (command) => command.action === "send" ? DONE : {});
    await run("claude-opus", "one", "task");
    const interactive = run("claude-opus");
    stdin.end();
    await interactive;
    expect(fake.options.map((options) => options.handoffHold)).toEqual([undefined, true]);
  });

  it("a send past the line waits on the card, and /handoff accept answers it so the send goes on", async () => {
    heldOffice();
    const running = run("claude-opus");
    type("fix the parser");
    await until(() => expect(commands().map((c) => c.action)).toContain("send"));
    fake.onEvent!({ soldier: "claude-opus", type: "handoff", data: { state: "handoff ready" } });
    await until(() => expect(logs.join("\n")).toContain("/handoff accept · /handoff edit · /handoff go"));
    type("/handoff accept");
    await until(() => expect(logs).toContain("all done"));
    stdin.end();
    await running;
    expect(commands()).toContainEqual({ action: "handoff_choice", soldier: "claude-opus", choice: "accept" });
    expect(logs).toContain("claude-opus starts a fresh session with its summary.");
    expect(errors.filter((e) => e.includes("working"))).toEqual([]);
  });

  it("/handoff edit sends the typed lines raw, up to a lone dot; an empty edit and an unknown word send nothing", async () => {
    heldOffice();
    const running = run("claude-opus");
    type("/handoff nonsense");
    type("/handoff edit");
    type(".");
    type("/handoff edit");
    type("working on: \u001b[1mtests");
    type("open: none");
    type(".");
    await until(() => expect(logs).toContain("claude-opus starts a fresh session with your summary."));
    stdin.end();
    await running;
    expect(commands().filter((c) => c.action !== "open")).toEqual([{ action: "handoff_choice", soldier: "claude-opus", choice: "edit", summary: "working on: \u001b[1mtests\nopen: none" }]);
    expect(errors).toEqual(["use /handoff, /handoff accept, /handoff edit, /handoff go or /handoff retry", "an empty summary starts nothing; the card stays"]);
  });

  it("/handoff go keeps going, and /handoff alone shows the card", async () => {
    heldOffice();
    const running = run("claude-opus");
    type("/handoff");
    type("/handoff go");
    await until(() => expect(logs).toContain("claude-opus keeps going; it is asked again after 20k more."));
    stdin.end();
    await running;
    expect(commands().filter((c) => c.action !== "open")).toEqual([{ action: "handoff", soldier: "claude-opus" }, { action: "handoff_choice", soldier: "claude-opus", choice: "keep going" }]);
    expect(logs.join("\n")).toContain("Handoff ready: claude-opus wrote its summary");
  });

  it("Ctrl+C on a send the card holds says the send is still held and how to answer or leave (review 319 C1)", async () => {
    heldOffice();
    const running = run("claude-opus");
    type("fix the parser");
    await until(() => expect(commands().map((c) => c.action)).toContain("send"));
    fake.onEvent!({ soldier: "claude-opus", type: "handoff", data: { state: "handoff ready" } });
    process.emit("SIGINT");
    await until(() => expect(errors.join("\n")).toContain("claude-opus's handoff card is still up, so the send stays held: answer with /handoff accept"));
    expect(errors.join("\n")).toContain("or leave with /exit.");
    type("/handoff go");
    await until(() => expect(logs).toContain("all done"));
    stdin.end();
    await running;
  });

  it("the Ctrl+C line lists only the choices the card offers (review 320 C1)", async () => {
    heldOffice();
    const held = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (command) => command.action === "handoff" ? { state: "handoff ready", reason: "none", held: 1, choices: ["edit", "retry", "keep going"] } : held(command));
    const running = run("claude-opus");
    type("fix the parser");
    await until(() => expect(commands().map((c) => c.action)).toContain("send"));
    fake.onEvent!({ soldier: "claude-opus", type: "handoff", data: { state: "handoff ready" } });
    process.emit("SIGINT");
    await until(() => expect(errors).toContain("claude-opus's handoff card is still up, so the send stays held: answer with /handoff edit, /handoff retry or /handoff go (/handoff shows the card), or leave with /exit."));
    expect(errors.join("\n")).not.toContain("/handoff accept");
    type("/handoff go");
    await until(() => expect(logs).toContain("all done"));
    stdin.end();
    await running;
  });

  /** Review 322 C1: Ctrl+C on a held send whose card read is `read`; returns the stderr lines once the read has settled. */
  async function ctrlCWithRead(state: string, read: () => Promise<unknown>, meanwhile?: () => void) {
    heldOffice();
    const held = fake.request.getMockImplementation()!;
    let settled: Promise<unknown> | undefined;
    let stopped = false;
    fake.request.mockImplementation(async (command) => command.action !== "handoff" ? held(command) : stopped ? (settled = read()) : READY);
    const running = run("claude-opus");
    type("fix the parser");
    await until(() => expect(commands().map((c) => c.action)).toContain("send"));
    fake.onEvent!({ soldier: "claude-opus", type: "handoff", data: { state } });
    stopped = true;
    process.emit("SIGINT");
    await until(() => expect(settled).toBeDefined());
    meanwhile?.();
    await settled!.catch(() => {});
    await new Promise((done) => setTimeout(done, 20));
    const said = errors.filter((line) => line.includes("handoff card is still up"));
    type("/handoff go");
    await until(() => expect(logs).toContain("all done"));
    stdin.end();
    await running;
    return said;
  }

  it("a failed card read names no choice and points at /handoff (review 322 C1)", async () => {
    expect(await ctrlCWithRead("handoff ready", async () => { throw new Error("office gone"); }))
      .toEqual(["claude-opus's handoff card is still up, so the send stays held: /handoff shows the card and its choices, or leave with /exit."]);
  });

  it("a card still being written says its choices come with its summary (review 322 C1)", async () => {
    expect(await ctrlCWithRead("preparing handoff", async () => ({ state: "preparing handoff", held: 1, choices: [] })))
      .toEqual(["claude-opus's handoff card is still up, so the send stays held: its choices come once its summary is written (/handoff shows the card), or leave with /exit."]);
  });

  it("a card answered while it is read prints no held line (review 322 C1)", async () => {
    let answer!: (view: unknown) => void;
    const said = await ctrlCWithRead("handoff ready", () => new Promise((done) => { answer = done; }), () => {
      fake.onEvent!({ soldier: "claude-opus", type: "handoff", data: { state: "accepted" } });
      answer(READY);
    });
    expect(said).toEqual([]);
  });

  it("a card the office no longer has prints no held line (review 322 C1)", async () => {
    expect(await ctrlCWithRead("handoff ready", async () => null)).toEqual([]);
  });
});

describe("renderHandoff", () => {
  it("escapes the summary's controls for display only, line by line, and offers only the card's choices", () => {
    expect(renderHandoff("claude-opus", READY as never).split("\n")).toEqual([
      "Handoff ready: claude-opus wrote its summary; messages to it are held until you choose (1 waiting).",
      "  working on: the parser",
      "  files: src/\\u{1b}[31mred.ts",
      "/handoff accept · /handoff edit · /handoff go",
    ]);
    expect(renderHandoff("claude-opus", { state: "handoff ready", reason: "the turn \u202efailed", held: 0, choices: ["edit", "retry", "keep going"] }))
      .toBe("Handoff ready: claude-opus wrote no summary (the turn \\u{202e}failed); messages to it are held until you choose (0 waiting).\n/handoff edit · /handoff retry · /handoff go");
    expect(renderHandoff("claude-opus", null)).toBe("claude-opus has no handoff card open.");
  });
});
