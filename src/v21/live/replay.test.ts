import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadReplay, officeRoot, parseLog, replayAt, replayModel, replayProps } from "./replay.js";
import type { Soldier } from "../ui/model.js";

const army: Soldier[] = [
  { id: "iron", name: "Iron", tag: "Ir", colour: "s5", host: "claude", queued: 0, model: "sonnet", state: "work", tokensK: 9, task: "live" },
  { id: "beru", name: "Beru", tag: "Be", colour: "s1", host: "grok", queued: 0, model: "grok", state: "idle", tokensK: 3, task: "live" },
];
const T = (s: number) => `2026-12-04T14:31:${String(s).padStart(2, "0")}.000Z`;
const row = (o: Record<string, unknown>) => JSON.stringify(o);
const opened = (s: number, soldier = "iron") => row({ soldier, type: "opened", data: { session: soldier }, time: T(s) });
const started = (s: number, opening: string, text = "do it", soldier = "iron") => row({ soldier, type: "turn_started", data: { text }, opening, time: T(s) });
const confirmed = (s: number, opening: string) => row({ type: "turn_confirmed", opening, time: T(s) });
const delivery = (s: number, state: string, result: Record<string, unknown>, soldier = "iron") =>
  row({ soldier, type: "delivery", data: { state, result }, time: T(s) });
const log = (...lines: string[]) => lines.join("\n") + "\n";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function logsDir(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "replay-"));
  dirs.push(root);
  const dir = join(root, ".shadow", "v2", "logs");
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return { root, dir };
}
const model = (text: string, name = "iron.jsonl") => replayModel(parseLog(name, text).records, army);

describe("T6 replay from the session logs", () => {
  it("steps through a finished run: sent, then answered", () => {
    const m = model(log(opened(1), started(2, "a"), confirmed(2, "a"), delivery(9, "answered", { status: "completed", summary: "done" })));
    expect(m.steps.map((s) => s.kind)).toEqual(["sent", "answered"]);
    const first = replayAt(m, 1), last = replayAt(m, 2);
    expect(first.replay).toMatchObject({ step: 1, steps: 2, at: "14:31:02" });
    expect(first.scene.briefs).toMatchObject({ sent: 1, answered: 0 });
    expect(first.view.soldiers.find((s) => s.id === "iron")?.state).toBe("work");
    expect(last.scene.briefs).toMatchObject({ sent: 1, answered: 1 });
    expect(last.view.soldiers.find((s) => s.id === "iron")?.state).toBe("idle");
    expect(last.scene.messages.map((x) => x.kind)).toEqual(["brief", "summary"]);
  });

  it("a soldier with no record is not started; one that opened is idle", () => {
    const m = model(log(opened(1)));
    const at = replayAt(m, m.steps.length);
    expect(at.view.soldiers.find((s) => s.id === "beru")?.state).toBe("off");
    expect(at.view.soldiers.find((s) => s.id === "iron")?.state).toBe("idle");
  });

  it("stream died: a log cut off mid-line replays what is whole and says it was cut", () => {
    const whole = log(opened(1), started(2, "a"), confirmed(2, "a"));
    const parsed = parseLog("iron.jsonl", whole + '{"soldier":"iron","type":"delivery","data":{"sta');
    expect(parsed.cut).toBe(true);
    expect(parsed.records).toHaveLength(3);
    const m = replayModel(parsed.records, army);
    const at = replayAt(m, m.steps.length);
    expect(at.view.soldiers.find((s) => s.id === "iron")?.state).toBe("work"); // never answered: still in its turn
    expect(at.scene.briefs).toMatchObject({ sent: 1, answered: 0 });
  });

  it("garbage lines are skipped and counted, never thrown", () => {
    const p = parseLog("iron.jsonl", log(opened(1), "not json", "[1,2]", "null", started(2, "a"), confirmed(2, "a")));
    expect(p.records).toHaveLength(3);
    expect(p.skipped).toBe(3);
    expect(p.cut).toBe(false);
  });

  it("a cancelled turn replays as interrupted and counts once", () => {
    const m = model(log(opened(1), started(2, "a"), confirmed(2, "a"),
      delivery(5, "interrupted", { status: "interrupted", summary: "stopped" })));
    expect(m.steps.map((s) => s.kind)).toEqual(["sent", "interrupted"]);
    const at = replayAt(m, 2);
    expect(at.scene.briefs).toMatchObject({ sent: 1, answered: 0 });
    expect(at.scene.cards.iron?.note?.text).toContain("interrupted");
    expect(at.view.soldiers.find((s) => s.id === "iron")?.state).toBe("idle");
  });

  it("an error turn replays as an error, with the error kind", () => {
    const m = model(log(opened(1), started(2, "a"), confirmed(2, "a"),
      delivery(5, "interrupted", { status: "failed", summary: "x", error: { kind: "rate_limit", message: "slow down" } })));
    const at = replayAt(m, m.steps.length);
    expect(m.steps.at(-1)?.kind).toBe("failed");
    expect(at.view.soldiers.find((s) => s.id === "iron")?.state).toBe("err");
    expect(at.scene.cards.iron?.note?.text).toContain("rate_limit");
    expect(at.scene.briefs.answered).toBe(0);
  });

  it("a retried turn is one turn: a refused opening, a native retry notice and a repeated line add nothing", () => {
    const refused = row({ type: "turn_refused", openings: ["a"], time: T(3) });
    const retryNotice = row({ soldier: "iron", type: "notice", data: { kind: "retry", message: "retrying" }, time: T(6) });
    const dup = delivery(9, "answered", { status: "completed", summary: "done" });
    const m = model(log(opened(1), started(2, "a"), refused, started(4, "b"), confirmed(4, "b"), retryNotice, dup, dup));
    expect(m.steps.map((s) => s.kind)).toEqual(["sent", "answered"]);
    const at = replayAt(m, m.steps.length);
    expect(at.scene.briefs).toMatchObject({ sent: 1, answered: 1 });
    expect(at.scene.messages.filter((x) => x.kind === "brief")).toHaveLength(1);
  });

  it("a confirmed opening that a later turn_refused names is not a send either", () => {
    const m = model(log(opened(1), started(2, "a"), confirmed(2, "a"), row({ type: "turn_refused", openings: ["a"], time: T(3) })));
    expect(m.steps).toHaveLength(0);
  });

  it("a reported cost is summed; an estimate stays labeled estimate and is never added to it", () => {
    const usage = (cost: number, source?: string) => ({ status: "completed", summary: "s", usage: { costUsd: cost, ...(source ? { costSource: source } : {}) } });
    const m = model(log(opened(1),
      started(2, "a"), confirmed(2, "a"), delivery(3, "answered", usage(0.25)),
      started(4, "b"), confirmed(4, "b"), delivery(5, "answered", usage(0.5, "native_cli_estimate"))));
    const at = replayAt(m, m.steps.length);
    expect(at.cost).toEqual({ reported: 0.25, estimated: 0.5 });
    const note = at.scene.cards.iron?.note?.text ?? "";
    expect(note).toContain("estimate $0.50");
    expect(note).not.toContain("$0.75");
    expect(at.scene.briefs.costUsd).toBe(0.25);
  });

  it("no cost reported shows no cost", () => {
    const m = model(log(opened(1), started(2, "a"), confirmed(2, "a"), delivery(3, "answered", { status: "completed", summary: "s" })));
    const at = replayAt(m, m.steps.length);
    expect(at.cost).toEqual({});
    expect(at.scene.briefs.costUsd).toBeUndefined();
  });

  it("cross-model output with missing fields never crashes and unprintable text is escaped", () => {
    const text = log(opened(1, "beru"),
      row({ soldier: "beru", type: "turn_started", data: null, time: T(2) }),
      row({ soldier: "beru", type: "delivery", time: T(3) }),
      row({ soldier: "beru", type: "delivery", data: { result: { summary: "a\u001b[31mred" } }, time: T(4) }),
      row({ type: "delivery", data: {}, time: T(5) }),
      row({ soldier: "ghost", type: "delivery", data: { state: "answered", result: {} }, time: T(6) }));
    const m = model(text, "beru.jsonl");
    const at = replayAt(m, m.steps.length);
    expect(JSON.stringify(at.scene.messages)).not.toContain("\u001b");
    expect(at.replay.steps).toBe(m.steps.length);
  });

  it("two soldiers' logs merge by time; the track and the step label follow the steps", () => {
    const iron = log(opened(1), started(2, "a"), confirmed(2, "a"), delivery(8, "answered", { status: "completed", summary: "i" }));
    const beru = log(opened(1, "beru"), started(4, "c", "go", "beru"), confirmed(4, "c"));
    const m = replayModel([...parseLog("iron.jsonl", iron).records, ...parseLog("beru.jsonl", beru).records], army);
    expect(m.steps.map((s) => `${s.soldier}:${s.kind}`)).toEqual(["iron:sent", "beru:sent", "iron:answered"]);
    expect(replayAt(m, 3).replay.track).toBe("■■◆");
    expect(replayAt(m, 1).scene.cards.beru?.note).toBeUndefined();
  });

  it("an empty run replays as step 0 of 0", () => {
    const at = replayAt(replayModel([], army), 0);
    expect(at.replay).toMatchObject({ step: 0, steps: 0 });
  });

  it("a step past the end is the last step", () => {
    const m = model(log(opened(1), started(2, "a"), confirmed(2, "a")));
    expect(replayAt(m, 99).replay.step).toBe(1);
  });
});

describe("T6 reading the logs from disk", () => {
  it("reads every .jsonl in the logs folder, and writes nothing", async () => {
    const { dir } = await logsDir({
      "iron.jsonl": log(opened(1), started(2, "a"), confirmed(2, "a"), delivery(9, "answered", { status: "completed", summary: "d" })),
      "post-office.jsonl": log(row({ type: "started", time: T(0), pid: 1 })),
      "notes.txt": "ignored",
    });
    const before = await Promise.all((await readdir(dir)).sort().map(async (n) => [n, await readFile(join(dir, n), "utf8")]));
    const m = await loadReplay(dir, army);
    expect(m.steps.map((s) => s.kind)).toEqual(["sent", "answered"]);
    const after = await Promise.all((await readdir(dir)).sort().map(async (n) => [n, await readFile(join(dir, n), "utf8")]));
    expect(after).toEqual(before);
  });

  it("a missing or unreadable folder is an empty replay, not a crash", async () => {
    expect((await loadReplay(join(tmpdir(), "no-such-replay-dir-366"), army)).steps).toEqual([]);
  });

  it("replayProps reads the run's folder under the root and shows its last step", async () => {
    const { root } = await logsDir({ "iron.jsonl": log(opened(1), started(2, "a"), confirmed(2, "a")) });
    const props = replayProps(root, army);
    expect(props.replay).toMatchObject({ step: 1, steps: 1 });
    expect(replayProps(join(root, "elsewhere"), army).replay.steps).toBe(0);
  });
});

describe("T6 only the latest run", () => {
  it("an earlier run's records in the same logs are not replayed", () => {
    const start = (s: number) => row({ type: "started", time: T(s), pid: 1 });
    const text = log(start(0), opened(1), started(2, "a"), confirmed(2, "a"), start(20), opened(21), started(22, "b"), confirmed(22, "b"));
    const m = replayModel(parseLog("post-office.jsonl", text).records, army);
    expect(m.steps.map((s) => s.kind)).toEqual(["sent"]);
    expect(replayAt(m, 1).scene.briefs.sent).toBe(1);
  });
});

describe("build notes 209", () => {
  it("C1: started from a subfolder, the replay reads the office's logs under the repository root", async () => {
    const { root } = await logsDir({ "iron.jsonl": log(opened(1), started(2, "a"), confirmed(2, "a")) });
    await mkdir(join(root, ".git"));
    const sub = join(root, "src", "deep");
    await mkdir(sub, { recursive: true });
    expect(officeRoot(sub)).toBe(root);
    expect(replayProps(sub, army).replay.steps).toBe(0); // the old call: the cwd itself holds no logs
    expect(replayProps(officeRoot(sub), army).replay).toMatchObject({ step: 1, steps: 1 });
  });

  it("C2: a cut log and skipped lines are said on the replay screen, and a clean run says nothing", async () => {
    const whole = log(opened(1), started(2, "a"), confirmed(2, "a"));
    const clean = await logsDir({ "iron.jsonl": whole });
    expect(replayProps(clean.root, army).scene.hint).toBe("esc back to live");
    const cut = await logsDir({ "iron.jsonl": whole + '{"soldier":"iron","type":"deliv' });
    expect(replayProps(cut.root, army).scene.hint).toBe("esc back to live · log cut off");
    const bad = await logsDir({ "iron.jsonl": log(opened(1), "not json", "[1]", started(2, "a"), confirmed(2, "a")) });
    expect(replayProps(bad.root, army).scene.hint).toBe("esc back to live · 2 bad lines skipped");
  });

  it("a whole last row with no newline counts; only a broken one is a cut", () => {
    const whole = log(opened(1), started(2, "a")) + confirmed(2, "a");
    const parsed = parseLog("iron.jsonl", whole);
    expect([parsed.cut, parsed.records.map((r) => r.type)]).toEqual([false, ["opened", "turn_started", "turn_confirmed"]]);
  });

  it("C3: a log last written before the run began is not read; one written at that very time is", async () => {
    const start = (s: number) => row({ type: "started", time: T(s), pid: 1 });
    const { dir, root } = await logsDir({
      "post-office.jsonl": log(start(0), start(20)),
      "old.jsonl": log(opened(1, "old"), started(2, "o", "old run", "old"), confirmed(2, "o")),
      "tie.jsonl": log(opened(21, "tie"), started(22, "t", "same time", "tie"), confirmed(22, "t")),
      "new.jsonl": log(opened(21), started(23, "n"), confirmed(23, "n")),
    });
    const at = (s: number) => new Date(T(s));
    await utimes(join(dir, "old.jsonl"), at(2), at(2));
    await utimes(join(dir, "tie.jsonl"), at(20), at(20)); // written at the very time the run began
    await utimes(join(dir, "new.jsonl"), at(30), at(30));
    const props = replayProps(root, army);
    expect(props.scene.messages.map((x) => x.to).sort()).toEqual(["iron", "tie"]);
    expect(props.scene.briefs.sent).toBe(2);
  });

  it("C3: each line is parsed once: the confirmation is found in the same pass", () => {
    const spy = vi.spyOn(JSON, "parse");
    const text = log(opened(1), started(2, "a"), confirmed(2, "a"), started(3, "b"));
    const parsed = parseLog("iron.jsonl", text);
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(calls).toBe(4);
    expect(parsed.records.filter((r) => r.type === "turn_started").map((r) => r.opening)).toEqual(["a"]);
  });
});
