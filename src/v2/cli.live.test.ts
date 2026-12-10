import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLiveCommand, TRUST_ANSWER, TRUST_QUESTION } from "./cli.js";
import { loadPolicy, parsePolicy } from "./policy.js";
import { policyStartLine } from "./roster.js";
import { TRUST_FILE_NAMES } from "./trustRows.js";

// Limits of this file (V9): `sa live` runs against a fake stdin and a fake OfficeClient. No real post office
// (T5 gives it the trust card), no real TTY, no macOS. Ctrl+C is `process.emit("SIGINT")`.
const fake = vi.hoisted(() => ({ request: vi.fn<(command: Record<string, unknown>) => Promise<unknown>>(), close: vi.fn(async () => {}), onEvent: undefined as ((event: { soldier?: string; type: string; data: unknown }) => void) | undefined }));
vi.mock("./client.js", () => ({ OfficeClient: class {
  request = fake.request; close = fake.close;
  constructor(options: { onEvent?: typeof fake.onEvent }) { fake.onEvent = options.onEvent; }
} }));

const H = (digit: string) => digit.repeat(64);
/** A trust card as the post office gives it: its own identity (#143 C4), named by its first hash here, and a soldier row from the roster. */
const cardId = (hashes: string[]) => `card-${hashes[0]![0]}`;
const card = (...hashes: string[]) => ({ trust: { card: cardId(hashes), rows: [
  ...hashes.map((hash, i) => ({ kind: "file", name: TRUST_FILE_NAMES[i]!, state: "new", hash })),
  { kind: "soldier", name: "claude-opus", cli: "claude", model: "opus", autonomy: "full" },
] } });
const DONE = { status: "completed", text: "all done", refusal: false };

let stdin: PassThrough;
let stdout: string;
let stderr: string;
let logs: string[];
let errors: string[];
const realStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
const originalExitCode = process.exitCode;
beforeEach(() => {
  stdin = new PassThrough(); stdout = ""; stderr = ""; logs = []; errors = [];
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { stdout += String(chunk); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { stderr += String(chunk); return true; });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
});
afterEach(() => {
  Object.defineProperty(process, "stdin", realStdin);
  process.exitCode = originalExitCode;
  vi.restoreAllMocks(); fake.request.mockReset(); fake.close.mockClear();
});

/** `vi.waitFor` with a longer budget: the owner's machine is slow under load. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const commands = () => fake.request.mock.calls.map(([command]) => command);
const actions = () => commands().map((command) => command.action);
/** An office that answers `open` and `send` with the queued cards first, then cleanly; `trust` goes to `trust`. */
function office(queued: { open?: unknown[]; send?: unknown[] } = {}, trust: () => Promise<unknown> = async () => ({})) {
  const left = { open: [...(queued.open ?? [])], send: [...(queued.send ?? [])] };
  fake.request.mockImplementation(async (command) => {
    if (command.action === "trust") return trust();
    const next = command.action === "open" || command.action === "send" ? left[command.action].shift() : undefined;
    return next ?? (command.action === "send" ? DONE : {});
  });
}
const run = (...args: string[]) => { const program = new Command(); registerLiveCommand(program); return program.parseAsync(["node", "sa", "live", ...args]); };
const cards = (shown: () => string = () => stdout) => shown().split(TRUST_QUESTION).length - 1;
/** Waits until the nth card is on screen, then types `line`. */
const answerCard = async (n: number, line: string, shown?: () => string) => { await until(() => expect(cards(shown)).toBe(n)); stdin.write(`${line}\n`); };
const ctrlC = () => process.emit("SIGINT");

describe("sa live asks the trust question", () => {
  it("before the soldier opens: records the typed answer, then opens and sends the single task", async () => {
    office({ open: [card(H("a"), H("b"))] });
    const running = run("claude-opus", "do", "it");
    await answerCard(1, TRUST_ANSWER);
    await running;
    expect(commands()).toEqual([{ action: "open", soldier: "claude-opus" }, { action: "trust", card: cardId([H("a"), H("b")]), hashes: [H("a"), H("b")] }, { action: "open", soldier: "claude-opus" }, { action: "send", soldier: "claude-opus", text: "do it" }]);
    expect(logs).toEqual(["all done"]);
    expect(process.exitCode).toBe(originalExitCode);
  });

  it("with --json keeps the card and its question on stderr, so stdout holds only the result", async () => {
    office({ send: [card(H("a"))] });
    const running = run("claude-opus", "task", "--json");
    await answerCard(1, TRUST_ANSWER, () => stderr);
    await running;
    expect(stderr).toContain(TRUST_QUESTION);
    expect(stdout).not.toContain(TRUST_QUESTION);
    expect(JSON.parse(logs.join("\n"))).toEqual(DONE);
  });

  it("in the interactive form: a card at send time takes the next typed line as its answer, then the task goes through", async () => {
    office({ send: [card(H("a"))] });
    const running = run("claude-opus");
    await until(() => expect(actions()).toEqual(["open"]));
    stdin.write("hello\n");
    await answerCard(1, TRUST_ANSWER);
    await until(() => expect(logs).toEqual(["all done"]));
    stdin.write("/exit\n");
    await running;
    expect(actions()).toEqual(["open", "send", "trust", "send"]);
    expect(commands().filter((command) => command.action === "send")).toEqual([{ action: "send", soldier: "claude-opus", text: "hello" }, { action: "send", soldier: "claude-opus", text: "hello" }]);
    expect(process.exitCode).toBe(originalExitCode);
  });

  it("shows a second card with only its own hashes when the roster changed after the first answer", async () => {
    office({ open: [card(H("a"), H("b")), card(H("c"))] });
    const running = run("claude-opus", "task");
    await answerCard(1, TRUST_ANSWER);
    await answerCard(2, TRUST_ANSWER);
    await running;
    expect(commands().filter((command) => command.action === "trust").map((command) => [command.card, command.hashes])).toEqual([[cardId([H("a")]), [H("a"), H("b")]], [cardId([H("c")]), [H("c")]]]);
    expect(actions().slice(-2)).toEqual(["open", "send"]);
  });

  it("with a refused answer starts nothing, and exits 1", async () => {
    office({ open: [card(H("a"))] });
    const running = run("claude-opus", "task");
    await answerCard(1, "Not now");
    await running;
    expect(actions()).toEqual(["open"]);
    expect(errors.join("\n")).toContain("you chose Not now");
    expect(process.exitCode).toBe(1);
  });

  it("with a rejected trust request ends with its error, repeats nothing, and exits 1", async () => {
    office({ open: [card(H("a"))] }, async () => { throw new Error("the trust record can't be written: EACCES"); });
    const running = run("claude-opus", "task");
    await answerCard(1, TRUST_ANSWER);
    await running;
    expect(actions()).toEqual(["open", "trust"]);
    expect(errors.join("\n")).toContain("EACCES");
    expect(process.exitCode).toBe(1);
  });
});

describe("sa live when stdin closes mid-question", () => {
  it("accepts nothing at the card of a single task, and exits 1", async () => {
    office({ open: [card(H("a"))] });
    const running = run("claude-opus", "task");
    await until(() => expect(cards()).toBe(1));
    stdin.end();
    await running;
    expect(actions()).toEqual(["open"]);
    expect(errors.join("\n")).toContain("input ended before an answer");
    expect(process.exitCode).toBe(1);
  });

  it("accepts nothing at a send-time card of the interactive form, and exits 1", async () => {
    office({ send: [card(H("a"))] });
    const running = run("claude-opus");
    await until(() => expect(actions()).toEqual(["open"]));
    stdin.write("hello\n");
    await until(() => expect(cards()).toBe(1));
    stdin.end();
    await running;
    expect(actions()).toEqual(["open", "send"]);
    expect(errors.join("\n")).toContain("input ended before an answer");
    expect(process.exitCode).toBe(1);
  });
});

describe("sa live when Ctrl+C comes", () => {
  it.each(["open", "send"] as const)("at the %s card: nothing is recorded or started, and it exits 130 (review 213 C1)", async (stage) => {
    office({ [stage]: [card(H("a"))] });
    const running = run("claude-opus", "task");
    await until(() => expect(cards()).toBe(1));
    ctrlC();
    await running;
    expect(actions()).toEqual(stage === "open" ? ["open"] : ["open", "send"]);
    expect(process.exitCode).toBe(130);
  });

  it.each(["open", "send"] as const)("while the %s card's trust request is in flight: no interrupt, no replay, exit 130 (C2)", async (stage) => {
    let settle!: () => void;
    office({ [stage]: [card(H("a"))] }, () => new Promise((resolve) => { settle = () => resolve({}); }));
    const running = run("claude-opus", "task");
    await answerCard(1, TRUST_ANSWER);
    await until(() => expect(actions()).toContain("trust"));
    ctrlC();
    settle();
    await running;
    expect(actions()).toEqual(stage === "open" ? ["open", "trust"] : ["open", "send", "trust"]);
    expect(process.exitCode).toBe(130);
  });

  it("at a send-time card of the interactive form: the card is not answered, nothing is recorded, the session goes on, and it exits 130", async () => {
    office({ send: [card(H("a"))] });
    const running = run("claude-opus");
    await until(() => expect(actions()).toEqual(["open"]));
    stdin.write("hello\n");
    await until(() => expect(cards()).toBe(1));
    ctrlC();
    await until(() => expect(errors.join("\n")).toContain("it was interrupted"));
    stdin.write("/exit\n");
    await running;
    expect(actions()).toEqual(["open", "send"]);
    expect(process.exitCode).toBe(130);
  });

  it("while the send is in flight, before its card: the interrupt is sent and the card that follows is declined, exit 130", async () => {
    let reply!: () => void;
    fake.request.mockImplementation(async (command) => command.action === "send" ? new Promise((resolve) => { reply = () => resolve(card(H("a"))); }) : {});
    const running = run("claude-opus", "task");
    await until(() => expect(actions()).toEqual(["open", "send"]));
    ctrlC();
    reply();
    await running;
    expect(actions()).toEqual(["open", "send", "interrupt"]);
    expect(errors.join(" ")).toContain("it was interrupted");
    expect(process.exitCode).toBe(130);
  });

  it("while the accepted task runs: the interrupt is sent, because the card no longer waits (C2)", async () => {
    let finish!: () => void;
    let sends = 0;
    office({ send: [card(H("a"))] });
    const answers = fake.request.getMockImplementation()!;
    fake.request.mockImplementation((command) => command.action === "send" && ++sends === 2
      ? new Promise((resolve) => { finish = () => resolve({ status: "interrupted", text: "", refusal: false, error: { kind: "other", message: "stopped" } }); })
      : answers(command));
    const running = run("claude-opus", "task");
    await answerCard(1, TRUST_ANSWER);
    await until(() => expect(actions()).toEqual(["open", "send", "trust", "send"]));
    ctrlC();
    await until(() => expect(actions().at(-1)).toBe("interrupt"));
    finish();
    await running;
    expect(commands().at(-1)).toEqual({ action: "interrupt", soldier: "claude-opus" });
    expect(process.exitCode).toBe(1);
  });
});

describe("sa live shows the policy start lines (ARM-9)", () => {
  const SECRET = "claude-secret-model";
  const LONG = "C:\\Users\\owner\\policies\\team\\shadow\\";
  /** The office's start lines in the order it writes them (`policy`, then the soldier's line and note), sent while the `open` command runs. */
  const lines = (policy: { type: string; data: unknown }) => [
    policy,
    { soldier: "scout", type: "soldier_policy", data: { entry: "claude *", message: "scout · claude synthetic · entry claude * · review · read-only (orchestratorDelegate.md)" } },
    { soldier: "scout", type: "policy_note", data: { message: `scout: orchestratorDelegate.md allows build, but the soldier policy entry claude * (${LONG.repeat(6)}policy.json) doesn't, so the policy holds and it takes no build` } },
    { soldier: "scout", type: "text", data: "not a policy line" },
    { type: "policy", data: { source: "environment", error: "no message" } },
  ];
  async function started(policy: { type: string; data: unknown }) {
    fake.request.mockImplementation(async (command) => {
      if (command.action === "open") for (const line of lines(policy)) fake.onEvent!(line);
      return command.action === "send" ? DONE : {};
    });
    await run("claude-opus", "do", "it", "--json");
  }

  it("prints each line on stderr while the command runs, bounded, and leaves stdout and the JSON result alone", async () => {
    await started({ type: "policy", data: { source: "default", hash: "abcdef123456", message: "soldier policy · default · abcdef123456" } });
    expect(errors).toHaveLength(3);
    expect(errors[0]).toBe("policy: soldier policy · default · abcdef123456");
    expect(errors[1]).toBe("policy: scout · claude synthetic · entry claude * · review · read-only (orchestratorDelegate.md)");
    expect(errors[2]).toMatch(/^policy: scout: orchestratorDelegate\.md allows build, but the soldier policy entry claude \* \(…\/policy\.json\) doesn't, so the policy holds and it takes no build$/);
    for (const line of errors) expect(line.length).toBeLessThanOrEqual(210);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ status: "completed", text: "all done" });
    expect(stdout).toBe("");
  });

  it("shows a policy that failed to parse by its source label and reason, with none of the policy's own text", async () => {
    const load = parsePolicy(`{"version":1,"models":[{"cli":"claude","model":${SECRET}}]}`, "environment");
    expect(load.ok).toBe(false);
    await started({ type: "policy", data: { source: "environment", error: load.ok ? "" : load.error, message: policyStartLine(load) } });
    expect(errors[0]).toMatch(/^policy: soldier policy \(environment\): not valid JSON \([a-z -]+\); no soldier starts until it is fixed/);
    expect(errors.join("\n")).not.toContain(SECRET);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ status: "completed" });
  });

  it("shows a missing policy file by its label and reason, and still says no soldier starts", async () => {
    // A real read of a file that is not there, under a long nested path with parentheses and spaces (review 276 C5).
    const path = join(tmpdir(), "OneDrive - Contoso (work)", "Documents (shared)", "shadow army", "policies", "team-a (new)", "policy.json");
    const load = loadPolicy({ SHADOW_POLICY: path }, { platform: process.platform });
    expect(load.ok).toBe(false);
    expect(load.ok ? "" : load.error).toContain("ENOENT");
    await started({ type: "policy", data: { source: path, error: load.ok ? "" : load.error, message: policyStartLine(load) } });
    expect(errors[0]!.length).toBeLessThanOrEqual(210);
    expect(errors[0]).toMatch(/^policy: soldier policy \(…\/policy\.json\): cannot be read \(ENOENT: no such file or directory, open '…\/policy\.json'\)/);
    expect(errors[0]).toMatch(/no soldier starts until it is fixed and the post office starts again$/);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ status: "completed" });
  });

  it("cuts a very long line and shows each control character as a placeholder", async () => {
    await started({ type: "policy", data: { source: "x", message: `soldier policy (${"x".repeat(500)}\u001b[2J)` } });
    expect(errors[0]!.length).toBeLessThanOrEqual(210);
    expect(errors[0]).toMatch(/…[^…]*\[2J\)$/);
    await started({ type: "policy", data: { source: "x", message: "a\u001b[2Jb\nc" } });
    expect(errors.at(-3)).toBe("policy: a\\u{1b}[2Jb c");
  });
});
