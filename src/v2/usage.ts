import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sanitize } from "./sanitize.js";

/** One soldier's usage today (SES-7). A figure is `undefined` when no turn reported it; `partial` marks a sum some turns left out. */
export interface SoldierUsage {
  soldier: string;
  sessions: number;
  messages: number;
  /** Input tokens, cached reads included. */
  input?: number;
  cached?: number;
  output?: number;
  costUsd?: number;
  /** Some reported cost is the CLI's own estimate (`costSource: "native_cli_estimate"`). */
  costEstimated: boolean;
  partial: { input: boolean; output: boolean; cost: boolean };
}
export interface UsageReport {
  rows: SoldierUsage[];
  /** Logs that changed today but could not be read: their figures are missing from the table. */
  unread: string[];
}
/** A session log's line, as the post office writes it (`opened` and `delivery` records, OBS-3). */
export interface LogRecord { soldier?: unknown; type?: unknown; time?: unknown; data?: unknown }

const count = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" ? value as Record<string, unknown> : undefined;
const add = (total: number | undefined, value: number): number => (total ?? 0) + value;

/** The local day `now` is in, as [start, end) in milliseconds. */
export function today(now: Date): [number, number] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return [start.getTime(), new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()];
}

/**
 * Folds session logs into one row per soldier, sorted by name. `logs` maps a session id to its records. A session counts when it
 * was opened today or delivered a turn today; a message is a delivered turn (answered or interrupted). The normalized usage
 * leaves cached reads, and claude's cache writes, out of `inputTokens`, so input is their sum; a turn that reports input without
 * either read or wrote none. The cached share counts reads only: a cache write is input processed in full.
 */
export function foldUsage(logs: Iterable<[session: string, records: Iterable<LogRecord>]>, now: Date): SoldierUsage[] {
  const [start, end] = today(now);
  const rows = new Map<string, SoldierUsage & { ids: Set<string> }>();
  for (const [session, records] of logs) {
    for (const record of records) {
      if (typeof record.soldier !== "string" || (record.type !== "opened" && record.type !== "delivery")) continue;
      const time = typeof record.time === "string" ? Date.parse(record.time) : NaN;
      if (!(time >= start && time < end)) continue;
      const row = rows.get(record.soldier) ?? { soldier: record.soldier, sessions: 0, messages: 0, costEstimated: false, partial: { input: false, output: false, cost: false }, ids: new Set<string>() };
      rows.set(record.soldier, row);
      row.ids.add(session);
      if (record.type !== "delivery") continue;
      row.messages += 1;
      const usage = object(object(object(record.data)?.result)?.usage);
      const input = count(usage?.inputTokens), cached = count(usage?.cachedInputTokens) ?? 0, written = count(usage?.cacheCreationInputTokens) ?? 0;
      const output = count(usage?.outputTokens), cost = count(usage?.costUsd);
      // CH-2: a cache write some messages did not report is a known subtotal, so the input sum is at least this.
      if (input === undefined || usage?.cacheCreationPartial === true) row.partial.input = true;
      if (input !== undefined) { row.input = add(row.input, input + cached + written); row.cached = add(row.cached, cached); }
      if (output === undefined) row.partial.output = true; else row.output = add(row.output, output);
      if (cost === undefined) row.partial.cost = true;
      else { row.costUsd = add(row.costUsd, cost); if (usage?.costSource === "native_cli_estimate") row.costEstimated = true; }
    }
  }
  return [...rows.values()].sort((a, b) => a.soldier.localeCompare(b.soldier)).map(({ ids, ...row }) => ({ ...row, sessions: ids.size }));
}

async function* lines(path: string): AsyncGenerator<LogRecord> {
  const input = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of input) {
    // A line still being written, or a damaged one, is skipped: it is no turn's record.
    try { const record = JSON.parse(line) as unknown; if (object(record)) yield record as LogRecord; } catch { /* skip */ }
  }
}

/** Reads today's usage from the post office's session logs (`.shadow/v2/logs`). Logs last changed before today are not opened. */
export async function readUsage(logsDir: string, now = new Date()): Promise<UsageReport> {
  const [start] = today(now);
  const names = (await readdir(logsDir).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl") && name !== "post-office.jsonl");
  const logs: [string, LogRecord[]][] = [];
  const unread: string[] = [];
  for (const name of names) {
    const path = join(logsDir, name);
    try {
      if ((await stat(path)).mtimeMs < start) continue;
      const records: LogRecord[] = [];
      for await (const record of lines(path)) if (record.type === "opened" || record.type === "delivery") records.push(record);
      logs.push([name.slice(0, -".jsonl".length), records]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread.push(name);
    }
  }
  return { rows: foldUsage(logs, now), unread };
}

const tokens = (value: number | undefined, partial: boolean): string => value === undefined ? "—" : `${value.toLocaleString("en-US")}${partial ? "+" : ""}`;
const cost = (row: Pick<SoldierUsage, "costUsd" | "costEstimated" | "partial">): string =>
  row.costUsd === undefined ? "—" : `${row.costEstimated ? "~" : ""}$${row.costUsd.toFixed(2)}${row.partial.cost ? "+" : ""}`;
const share = (row: Pick<SoldierUsage, "input" | "cached">): string => row.input ? `${Math.round((row.cached ?? 0) * 100 / row.input)}%` : "—";

/** SES-7: the `/sessions` table, one row per soldier and a total row; "—" where no turn reported the figure. */
export function renderUsage(report: UsageReport): string {
  const notes = report.unread.length ? [`Not read (their figures are missing): ${report.unread.map(sanitize).join(", ")}`] : [];
  if (!report.rows.length) return ["No soldier has worked today.", ...notes].join("\n");
  const sum = (pick: (row: SoldierUsage) => number | undefined): number | undefined =>
    report.rows.reduce<number | undefined>((total, row) => pick(row) === undefined ? total : add(total, pick(row)!), undefined);
  const any = (pick: (row: SoldierUsage) => boolean): boolean => report.rows.some(pick);
  const total: SoldierUsage = {
    soldier: "Total", sessions: sum((row) => row.sessions)!, messages: sum((row) => row.messages)!,
    input: sum((row) => row.input), cached: sum((row) => row.cached), output: sum((row) => row.output), costUsd: sum((row) => row.costUsd),
    costEstimated: any((row) => row.costEstimated),
    partial: { input: any((row) => row.partial.input), output: any((row) => row.partial.output), cost: any((row) => row.partial.cost || (row.costUsd === undefined)) },
  };
  if (total.costUsd === undefined) total.partial.cost = false;
  const table = [["Soldier", "Sessions", "Messages", "Input", "Cached", "Output", "Cost"],
    ...[...report.rows, total].map((row) => [sanitize(row.soldier), String(row.sessions), String(row.messages),
      tokens(row.input, row.partial.input), share(row), tokens(row.output, row.partial.output), cost(row)])];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((cells) => [...cells[column]!].length)));
  const out = table.map((cells) => cells.map((cell, column) => column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)).join("  ").trimEnd());
  const marks = [
    ...(any((row) => row.costEstimated) ? ["~ the CLI's own cost estimate"] : []),
    ...([...report.rows, total].some((row) => (row.partial.input && row.input !== undefined) || (row.partial.output && row.output !== undefined) || (row.partial.cost && row.costUsd !== undefined))
      ? ["+ some turns did not report this figure, so the sum is at least this"] : []),
  ];
  return ["Usage today (input includes cached reads)", ...out, ...marks, ...notes].join("\n");
}
