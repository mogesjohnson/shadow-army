import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { foldUsage, readUsage, renderUsage, type LogRecord } from "./usage.js";

const now = new Date(2026, 11, 11, 15, 0);
const at = (hour: number, day = 11): string => new Date(2026, 11, day, hour).toISOString();
const opened = (soldier: string, hour = 9, day = 11): LogRecord => ({ soldier, type: "opened", time: at(hour, day), data: {} });
const delivery = (soldier: string, usage: Record<string, unknown> | undefined, hour = 10, day = 11): LogRecord =>
  ({ soldier, type: "delivery", time: at(hour, day), data: { state: "answered", result: { status: "completed", text: "", ...(usage ? { usage } : {}) } } });

describe("foldUsage (SES-7)", () => {
  it("counts sessions and messages today, input with cached reads, output and cost", () => {
    const rows = foldUsage([
      ["s1", [opened("iron"), delivery("iron", { inputTokens: 100, cachedInputTokens: 300, outputTokens: 50, costUsd: 0.25, costSource: "native_cli_estimate", raw: {} })]],
      ["s2", [opened("iron"), delivery("iron", { inputTokens: 20, outputTokens: 5, costUsd: 0.05, raw: {} })]],
      ["s3", [opened("blade"), delivery("blade", { inputTokens: 10, cachedInputTokens: 30, outputTokens: 4, raw: {} })]],
    ], now);
    expect(rows.map((row) => row.soldier)).toEqual(["blade", "iron"]);
    expect(rows[1]).toMatchObject({ sessions: 2, messages: 2, input: 420, cached: 300, output: 55, costUsd: 0.3, costEstimated: true, partial: { input: false, output: false, cost: false } });
    expect(rows[0]).toMatchObject({ sessions: 1, messages: 1, input: 40, cached: 30, output: 4, partial: { cost: true } });
    expect(rows[0]!.costUsd).toBeUndefined();
  });

  it("counts claude's cache writes in input but not in the cached share (C1, review 304)", () => {
    const rows = foldUsage([["s1", [opened("iron"), delivery("iron", { inputTokens: 6, cachedInputTokens: 14210, cacheCreationInputTokens: 21844, outputTokens: 412, raw: {} })]]], now);
    expect(rows[0]).toMatchObject({ input: 36060, cached: 14210 });
    expect(renderUsage({ rows, unread: [] })).toMatch(/iron\s+1\s+1\s+36,060\s+39%\s+412\s+—/);
  });

  it("marks input with + when a turn's cache write is a known subtotal (review 306 C2)", () => {
    const rows = foldUsage([["s1", [opened("iron"), delivery("iron", { inputTokens: 6, cachedInputTokens: 4, cacheCreationInputTokens: 10, cacheCreationPartial: true, outputTokens: 2, costUsd: 0.1, raw: {} })]]], now);
    expect(rows[0]).toMatchObject({ input: 20, partial: { input: true, output: false, cost: false } });
    const text = renderUsage({ rows, unread: [] });
    expect(text).toMatch(/iron\s+1\s+1\s+20\+/);
    expect(text).toContain("+ some turns did not report this figure");
  });

  it("leaves out other days, other records and bad figures, and marks what a turn did not report", () => {
    const rows = foldUsage([
      ["old", [opened("iron", 9, 10), delivery("iron", { inputTokens: 999, outputTokens: 9, raw: {} }, 23, 10)]],
      ["s1", [{ soldier: "iron", type: "turn_started", time: at(10) }, { type: "delivery", time: at(10) }, opened("iron", 1),
        delivery("iron", { inputTokens: -1, outputTokens: Number.NaN, costUsd: "1", raw: {} }), delivery("iron", undefined),
        delivery("iron", { inputTokens: 5, outputTokens: 1, raw: {} }, 0, 12)]],
    ], now);
    expect(rows).toEqual([{ soldier: "iron", sessions: 1, messages: 2, costEstimated: false, partial: { input: true, output: true, cost: true } }]);
  });
});

describe("renderUsage", () => {
  it("prints a row per soldier and a total, with a dash where no cost is reported (M4-AC5)", () => {
    const text = renderUsage({ rows: foldUsage([
      ["s1", [opened("iron"), delivery("iron", { inputTokens: 1000, cachedInputTokens: 3000, outputTokens: 50, costUsd: 0.25, costSource: "native_cli_estimate", raw: {} })]],
      ["s2", [opened("blade"), delivery("blade", { inputTokens: 10, outputTokens: 4, raw: {} })]],
    ], now), unread: [] });
    const lines = text.split("\n");
    expect(lines[1]).toMatch(/^Soldier\s+Sessions\s+Messages\s+Input\s+Cached\s+Output\s+Cost$/);
    expect(lines[2]).toMatch(/^blade\s+1\s+1\s+10\s+0%\s+4\s+—$/);
    expect(lines[3]).toMatch(/^iron\s+1\s+1\s+4,000\s+75%\s+50\s+~\$0\.25$/);
    expect(lines[4]).toMatch(/^Total\s+2\s+2\s+4,010\s+75%\s+54\s+~\$0\.25\+$/);
    expect(text).toContain("~ the CLI's own cost estimate");
    expect(text).toContain("+ some turns did not report");
  });

  it("prints a dash total when no CLI reported a cost, and says when nothing ran", () => {
    const text = renderUsage({ rows: foldUsage([["s", [delivery("grok", { inputTokens: 1, outputTokens: 1, raw: {} })]]], now), unread: [] });
    expect(text.split("\n")[3]).toMatch(/\s—$/);
    expect(text).not.toContain("+ some");
    expect(renderUsage({ rows: [], unread: ["x.jsonl"] })).toBe("No soldier has worked today.\nNot read (their figures are missing): x.jsonl");
  });

  it("escapes control characters in a soldier's name", () => {
    const text = renderUsage({ rows: foldUsage([["s", [opened("a\u001b[2Jb")]]], now), unread: [] });
    expect(text).not.toContain("\u001b");
  });
});

describe("readUsage", () => {
  let dir: string | undefined;
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it("reads today's session logs, skipping the post office's log, old files and damaged lines", async () => {
    dir = await mkdtemp(join(tmpdir(), "sa-usage-"));
    const lines = (records: LogRecord[]) => records.map((record) => JSON.stringify(record)).join("\n");
    await writeFile(join(dir, "s1.jsonl"), `${lines([opened("iron"), delivery("iron", { inputTokens: 7, outputTokens: 3, raw: {} })])}\n{"soldier":"iron","type":"deliv`);
    await writeFile(join(dir, "post-office.jsonl"), lines([delivery("iron", { inputTokens: 100, outputTokens: 1, raw: {} })]));
    await writeFile(join(dir, "old.jsonl"), lines([delivery("iron", { inputTokens: 100, outputTokens: 1, raw: {} })]));
    await utimes(join(dir, "s1.jsonl"), now, now);
    await utimes(join(dir, "old.jsonl"), new Date(2026, 11, 10), new Date(2026, 11, 10));
    await mkdir(join(dir, "folder.jsonl"));
    const report = await readUsage(dir, now);
    expect(report.rows).toEqual([expect.objectContaining({ soldier: "iron", sessions: 1, messages: 1, input: 7, output: 3 })]);
    expect(report.unread).toEqual(["folder.jsonl"]);
  });

  it("gives an empty report when there is no logs folder", async () => {
    expect(await readUsage(join(tmpdir(), "sa-usage-missing-folder"), now)).toEqual({ rows: [], unread: [] });
  });
});
