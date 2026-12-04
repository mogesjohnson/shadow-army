// Ink live wiring T6: replays a finished run from the session logs on disk (src/v2/logs.ts format).
// Read-only: it only lists and reads `*.jsonl` files, never writes, and never touches the live stream.
// A log may be cut off mid-line (the stream died), so a line that does not parse is skipped, and a cut last line is noted.
// A turn counts once: an opening that a `turn_refused` row names never went in, a native retry is a note, a repeated line is one.
// A cost the CLI reported is summed; an estimate (`costSource: native_cli_estimate`) is labeled "estimate" and never added to it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { safeText, type ArmyView, type Message, type Soldier, type SoldierState } from "../ui/model.js";
import type { Replay } from "../ui/replayRows.js";
import type { TableCard, TableScene } from "../ui/tableRows.js";

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const safe = (v: unknown, n = 120): string | undefined => {
  const s = str(v);
  if (!s) return undefined;
  const t = safeText(s.replace(/\s+/g, " ")).trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const money = (n: number) => `$${n.toFixed(2)}`;
const clock = (time: string) => (/^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)/.exec(time)?.[1] ?? "--:--:--");

/** One whole line of a log. */
export interface LogRecord { soldier?: string; type: string; data?: unknown; time: string; opening?: string; openings?: string[]; raw: string }
export interface ParsedLog { records: LogRecord[]; /** Lines that were not a JSON object. */ skipped: number; /** The last line had no end: the log was cut off. */ cut: boolean }

/** A log's text, line by line; a line that is not a JSON object is skipped, and an unfinished last line is noted. */
export function parseLog(_file: string, text: string): ParsedLog {
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  // A last line with no end that is still a whole row counts (as the log reader's recovery counts it); one that is not is a cut.
  let cut = false;
  if (last.trim()) { try { if (typeof obj(JSON.parse(last))?.type === "string") lines.push(last); else cut = true; } catch { cut = true; } }
  const records: LogRecord[] = [];
  let skipped = 0;
  // Each line is parsed once. A send is confirmed by a later `turn_confirmed` row naming its opening, unless a `turn_refused` row names it after (src/v2/logs.ts, C25).
  const sent = new Set<string>(), confirmed = new Set<string>(), refusedAfter = new Set<string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let v: unknown;
    try { v = JSON.parse(line); } catch { skipped++; continue; }
    const o = obj(v);
    if (!o || typeof o.type !== "string") { skipped++; continue; }
    const openings = Array.isArray(o.openings) ? o.openings.filter((x): x is string => typeof x === "string") : undefined;
    if (o.type === "turn_refused") for (const id of openings ?? []) refusedAfter.add(id);
    if (typeof o.opening === "string" && o.type === "turn_started") sent.add(o.opening);
    if (typeof o.opening === "string" && o.type === "turn_confirmed" && sent.has(o.opening)) confirmed.add(o.opening);
    if (o.type === "turn_refused" && Array.isArray(o.openings)) for (const id of o.openings) confirmed.delete(id);
    records.push({
      ...(str(o.soldier) ? { soldier: str(o.soldier) } : {}), type: o.type, data: o.data, time: str(o.time) ?? "",
      ...(str(o.opening) ? { opening: str(o.opening) } : {}), ...(openings ? { openings } : {}), raw: line,
    });
  }
  // A send counts only when its opening was confirmed and no later row refused it; an opening-less row is an older format's send.
  const kept = records.filter((r) => r.type !== "turn_started" || r.opening === undefined || (confirmed.has(r.opening) && !refusedAfter.has(r.opening)));
  return { records: kept, skipped, cut };
}

export type StepKind = "sent" | "answered" | "interrupted" | "failed" | "down";
export interface Step { kind: StepKind; soldier?: string; time: string; /** Index into the model's records. */ at: number }
export interface ReplayModel { records: LogRecord[]; steps: Step[]; army: Soldier[] }

const GLYPH: Record<StepKind, string> = { sent: "■", answered: "◆", interrupted: "□", failed: "!", down: "!" };

/** The time of the latest `started` row: the run is what the post office wrote since. */
const latestStart = (all: LogRecord[]) => all.filter((r) => r.type === "started" && r.time).map((r) => r.time).sort().at(-1);

/** The steps of a run: each send, each delivery and each soldier going down, in time order, a repeated line only once. */
export function replayModel(all: LogRecord[], army: Soldier[]): ReplayModel {
  // Logs are appended across runs: the run is what the post office wrote since its latest `started` row.
  const began = latestStart(all);
  const records = began ? all.filter((r) => r.time >= began) : all;
  const seen = new Set<string>();
  const ordered = records
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.time < b.r.time ? -1 : a.r.time > b.r.time ? 1 : a.i - b.i))
    .map(({ r }) => r)
    .filter((r) => {
      if (r.type !== "turn_started" && r.type !== "delivery" && r.type !== "down") return true;
      const key = `${r.soldier ?? ""}|${r.raw}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const steps: Step[] = [];
  ordered.forEach((r, at) => {
    if (r.type === "turn_started" && r.soldier) steps.push({ kind: "sent", soldier: r.soldier, time: r.time, at });
    else if (r.type === "delivery" && r.soldier) {
      const res = obj(obj(r.data)?.result);
      const failed = res?.status === "failed";
      const answered = obj(r.data)?.state === "answered" && !failed;
      steps.push({ kind: failed ? "failed" : answered ? "answered" : "interrupted", soldier: r.soldier, time: r.time, at });
    } else if (r.type === "down" && r.soldier) steps.push({ kind: "down", soldier: r.soldier, time: r.time, at });
  });
  return { records: ordered, steps, army };
}

export interface Moment { view: ArmyView; scene: TableScene; replay: Replay; cost: { reported?: number; estimated?: number } }

/** The board as it was after step `step` (1-based; 0 is before the first, and a step past the end is the last). */
export function replayAt(m: ReplayModel, step: number, width = 80, ascii = false): Moment {
  const n = Math.max(0, Math.min(m.steps.length, Math.floor(step) || 0));
  // The last step shows every record after it too; step 0 shows only what came before the first step.
  const upto = n === m.steps.length ? m.records.length - 1 : n === 0 ? m.steps[0]!.at - 1 : m.steps[n - 1]!.at;
  const state = new Map<string, SoldierState>();
  const notes = new Map<string, string>();
  const messages: Message[] = [];
  const counts = { sent: 0, answered: 0 };
  const cost: { reported?: number; estimated?: number } = {};
  const perSoldier = new Map<string, { reported?: number; estimated?: number }>();
  let first: string | undefined;
  for (const r of m.records.slice(0, upto + 1)) {
    const id = r.soldier;
    if (!id) continue;
    const time = clock(r.time);
    const d = obj(r.data);
    if (r.type === "opened" && !state.has(id)) state.set(id, "idle");
    else if (r.type === "turn_started") {
      counts.sent++; first ??= r.time;
      state.set(id, "work"); notes.set(id, "sent");
      messages.push({ time, from: "monarch", to: id, kind: "brief", text: safe(d?.text) ?? "no text recorded", status: "delivered" });
    } else if (r.type === "delivery") {
      const res = obj(d?.result);
      const failed = res?.status === "failed";
      const answered = d?.state === "answered" && !failed;
      const e = obj(res?.error);
      const err = [safe(e?.kind, 20), safe(e?.message, 80)].filter(Boolean).join(": ");
      if (answered) counts.answered++;
      state.set(id, failed ? "err" : "idle");
      const u = obj(res?.usage), c = num(u?.costUsd);
      const mine = perSoldier.get(id) ?? {};
      if (c !== undefined) {
        const est = u?.costSource === "native_cli_estimate";
        if (est) { cost.estimated = (cost.estimated ?? 0) + c; mine.estimated = (mine.estimated ?? 0) + c; }
        else { cost.reported = (cost.reported ?? 0) + c; mine.reported = (mine.reported ?? 0) + c; }
        perSoldier.set(id, mine);
      }
      notes.set(id, failed ? `failed${err ? `: ${err}` : ""}` : answered ? "delivered" : `interrupted${err ? `: ${err}` : ""}`);
      messages.push({ time, from: id, to: "monarch", kind: "summary", text: safe(res?.summary ?? res?.text) ?? "no summary recorded", status: answered ? "answered" : "delivered" });
    } else if (r.type === "down") { state.set(id, "down"); notes.set(id, `down: ${safe(d?.reason, 60) ?? "unknown"}`); }
  }
  const soldiers = m.army.map((s) => ({ ...s, state: state.get(s.id) ?? "off", queued: 0, tokensK: 0, task: notes.get(s.id) ?? "" }));
  const cards = Object.fromEntries(m.army.map((s): [string, TableCard] => {
    const note = notes.get(s.id), mine = perSoldier.get(s.id);
    const priced = [mine?.reported !== undefined ? money(mine.reported) : undefined, mine?.estimated !== undefined ? `estimate ${money(mine.estimated)}` : undefined].filter(Boolean);
    return [s.id, { role: "", ...(note ? { note: { text: `from the records: ${[note, ...priced].join(" · ")}`, tone: "dm" as const } } : {}) }];
  }));
  const at = n === 0 ? "--:--:--" : clock(m.steps[n - 1]!.time);
  const times = m.steps.map((s) => s.time).filter(Boolean);
  const scene: TableScene = {
    runId: "replay", hint: "esc back to live", messages, cards,
    briefs: { sent: counts.sent, answered: counts.answered, queued: 0, ...(first ? { sinceFirst: first } : {}), ...(cost.reported !== undefined ? { costUsd: cost.reported } : {}) },
  };
  const replay: Replay = {
    at, step: n, steps: m.steps.length, from: times.length ? clock(times[0]!) : "--:--", to: times.length ? clock(times[times.length - 1]!) : "--:--",
    track: m.steps.map((s) => GLYPH[s.kind]).join(""),
  };
  return { view: { soldiers, decisions: [], handoffs: [], width, ascii }, scene, replay, cost };
}

const LOGS = (root: string) => join(root, ".shadow", "v2", "logs");

function modelOf(files: { name: string; text: string }[], army: Soldier[]): ReplayModel {
  return replayModel(files.flatMap((f) => parseLog(f.name, f.text).records), army);
}

/** Reads a logs folder (async). A missing or unreadable folder or file is an empty replay of what could be read. */
export async function loadReplay(dir: string, army: Soldier[]): Promise<ReplayModel> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".jsonl")).sort();
  const files = await Promise.all(names.map(async (name) => ({ name, text: await readFile(join(dir, name), "utf8").catch(() => "") })));
  return modelOf(files, army);
}

/** The office's root: the folder holding `.git`, found from where `sa` started, as the office finds it (its logs sit under it). */
export function officeRoot(cwd: string): string {
  for (let dir = resolve(cwd), past = ""; dir !== past; past = dir, dir = dirname(dir)) if (existsSync(join(dir, ".git"))) return dir;
  return resolve(cwd);
}

const OFFICE_LOG = "post-office.jsonl";
const SLACK_MS = 2000;

/** Every log of the latest run, each read and parsed once. A file last written before the run's `started` row has nothing of it, so it is not read; one written at that very time is kept. */
function readRun(dir: string): ParsedLog[] & { unread: number } {
  let names: string[] = [];
  let unread = 0;
  try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort(); } catch { /* no logs yet */ }
  const read = (name: string) => { try { return readFileSync(join(dir, name), "utf8"); } catch { unread++; return ""; } };
  const office = names.includes(OFFICE_LOG) ? parseLog(OFFICE_LOG, read(OFFICE_LOG)) : undefined;
  const began = Date.parse(latestStart(office?.records ?? []) ?? "");
  const written = (name: string) => { try { return statSync(join(dir, name)).mtimeMs; } catch { return Infinity; } };
  const out: ParsedLog[] = [];
  for (const name of names) {
    if (name === OFFICE_LOG) { if (office) out.push(office); continue; }
    if (Number.isFinite(began) && written(name) + SLACK_MS < began) continue; // mtime is only a pre-filter: coarse or skewed clocks keep the file
    out.push(parseLog(name, read(name)));
  }
  return Object.assign(out, { unread });
}

/** What the replay screen takes for the run under `root`, at its last step: the one line the app calls. A cut log or skipped lines are said on the screen. */
export function replayProps(root: string, army: Soldier[], width = 80, ascii = false): Pick<Moment, "view" | "scene" | "replay"> {
  const logs = readRun(LOGS(root));
  const m = replayModel(logs.flatMap((l) => l.records), army);
  const { view, scene, replay } = replayAt(m, m.steps.length, width, ascii);
  const skipped = logs.reduce((n, l) => n + l.skipped, 0);
  const notes = [logs.some((l) => l.cut) ? "log cut off" : "", skipped ? `${skipped} bad line${skipped === 1 ? "" : "s"} skipped` : "", logs.unread ? `${logs.unread} log${logs.unread === 1 ? "" : "s"} unread` : ""].filter(Boolean);
  return { view, scene: notes.length ? { ...scene, hint: `${scene.hint} · ${notes.join(" · ")}` } : scene, replay };
}
