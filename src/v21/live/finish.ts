// Ink live wiring T5: folds `delivery` events into the finished screens, the summary of the last answer and the war ledger.
// Pure: the caller passes the clock. A cost the CLI reported is summed; an estimate (`costSource: native_cli_estimate`) is shown
// labeled "estimate" and never added to it (review 199 C4); a turn whose CLI reported no cost shows none.
import type { OfficeEvent } from "../../v2/postOffice.js";
import { safeText } from "../ui/model.js";
import type { LedgerLine } from "../ui/ledgerRows.js";
import type { Summary } from "../ui/summaryRows.js";

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const safe = (v: unknown, n = 80): string | undefined => {
  const s = str(v);
  if (!s) return undefined;
  const t = safeText(s.replace(/\s+/g, " ")).trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

interface Written { files: number; branch?: string; applied: string; line: string }
interface Last { soldier: string; answered: string; usage: string; changes: string; applied: string }
interface Line {
  soldier: string; briefs: number; answers: number; peakTokens: number; ms: number;
  /** When the current turn began; set by its first working event. */
  turnStart?: number;
  /** The sum of costs the CLIs reported; left out until one did. */
  reported?: number;
  /** The sum of estimates, shown on their own, never added to `reported`. */
  estimated?: number;
  outcome: LedgerLine["outcome"];
  write?: Written;
}
export interface FinishState { lines: Line[]; last?: Last }
export const emptyFinish = (): FinishState => ({ lines: [] });

const WORKING = new Set(["text", "thinking", "tool_call", "usage", "approval"]);
const kTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n));
const money = (n: number) => `$${n.toFixed(2)}`;
const blank = (soldier: string): Line => ({ soldier, briefs: 0, answers: 0, peakTokens: 0, ms: 0, outcome: { mark: "✓", text: "" } });

function usageText(u: Record<string, unknown> | undefined): { text: string; cost?: number; estimate?: number } {
  if (!u) return { text: "no usage reported" };
  const input = num(u.inputTokens), output = num(u.outputTokens), cost = num(u.costUsd);
  const estimated = u.costSource === "native_cli_estimate";
  const parts = [
    ...(input !== undefined ? [`${kTokens(input)} in`] : []), ...(output !== undefined ? [`${kTokens(output)} out`] : []),
    ...(cost !== undefined ? [estimated ? `estimate ${money(cost)}` : money(cost)] : []),
  ];
  return { text: parts.join(" · ") || "no usage reported", ...(cost !== undefined ? (estimated ? { estimate: cost } : { cost }) : {}) };
}

function written(w: Record<string, unknown> | undefined, logFailure: string | undefined): Written | undefined {
  if (!w) return undefined;
  const branch = safe(w.branch, 40);
  const files = Array.isArray(w.inScope) ? w.inScope.length : 0;
  const a = obj(w.apply);
  let applied = "nothing to apply";
  let tail = "nothing to apply";
  if (a?.applied === true && Array.isArray(a.files) && a.files.length) {
    const names = a.files.map((f) => safe(obj(f)?.path, 40) ?? "unknown");
    applied = `${plural(names.length, "file")} applied: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}`;
    tail = "applied ✓";
  } else if (a?.applied === false && Array.isArray(a.left) && a.left.length) {
    applied = `NOT cleanly applied, may still be changed: ${a.left.map((f) => safe(f, 40) ?? "unknown").join(", ")}; ${safe(a.reason, 120) ?? "unknown"}`;
    tail = "folder may be changed";
  } else if (a?.applied === false || (w.applicable === false && safe(w.reason, 80))) {
    applied = `not applied: ${safe(a?.reason ?? w.reason, 80) ?? "unknown"}`;
    tail = "not applied";
  }
  // #206 C14: a temporary patch folder the apply could not remove is a warning of its own, and the tail never says a clean "applied ✓".
  const cleanup = safe(a?.cleanup, 160);
  if (cleanup) {
    applied += `; ⚠ cleanup left behind: ${cleanup}`;
    tail = tail === "applied ✓" ? "applied, ⚠ cleanup failed" : `${tail}, ⚠ cleanup failed`;
  }
  const failure = safe(logFailure, 60);
  if (failure) applied += `; log failed: ${failure}`;
  return { files, branch, applied, line: `${plural(files, "file")}${branch ? ` on ${branch}` : ""} · ${tail}` };
}

/** One event in; only `delivery` ends a turn, and a soldier's first working event after one starts its clock. */
export function foldFinish(s: FinishState, ev: OfficeEvent, atMs: number): FinishState {
  const id = ev.soldier;
  if (!id) return s;
  const at = s.lines.findIndex((l) => l.soldier === id);
  const line = at >= 0 ? s.lines[at]! : blank(id);
  const put = (next: Line) => (at >= 0 ? s.lines.map((l, i) => (i === at ? next : l)) : [...s.lines, next]);
  if (ev.type !== "delivery") {
    if (!WORKING.has(ev.type)) return s;
    const d = obj(ev.data);
    const tokens = ev.type === "usage" && d?.scope === "main" ? num(d.contextTokens) ?? 0 : 0;
    return { ...s, lines: put({ ...line, turnStart: line.turnStart ?? atMs, peakTokens: Math.max(line.peakTokens, tokens) }) };
  }
  const data = obj(ev.data), r = obj(data?.result);
  const failed = r?.status === "failed";
  const answered = data?.state === "answered" && !failed;
  const u = usageText(obj(r?.usage));
  const write = written(obj(r?.write), str(r?.logFailure));
  const sum = safe(r?.summary ?? r?.text, 120) ?? "no summary";
  const e = obj(r?.error);
  const err = [safe(e?.kind, 20), safe(e?.message, 120)].filter(Boolean).join(": ") || undefined;
  const files = write ? `${plural(write.files, "file")}${write.branch ? ` on ${write.branch}` : ""}` : undefined;
  const outcome = [
    failed ? `failed${err ? `: ${err}` : ""}` : answered ? files ?? "answered" : `interrupted${err ? `: ${err}` : ""}`,
  ].join(" · ");
  const next: Line = {
    ...line, briefs: line.briefs + 1, answers: line.answers + (answered ? 1 : 0),
    peakTokens: Math.max(line.peakTokens, num(r?.contextTokens) ?? 0),
    ms: line.ms + (line.turnStart !== undefined ? Math.max(0, atMs - line.turnStart) : 0), turnStart: undefined,
    ...(u.cost !== undefined ? { reported: (line.reported ?? 0) + u.cost } : {}),
    ...(u.estimate !== undefined ? { estimated: (line.estimated ?? 0) + u.estimate } : {}),
    outcome: { mark: answered ? "✓" : "!", text: outcome }, write,
  };
  const last: Last = {
    soldier: id, answered: answered ? sum : failed ? `failed · ${err ?? sum}` : `interrupted · ${sum}${err ? ` · ${err}` : ""}`, usage: u.text,
    changes: files ?? "none", applied: write?.applied ?? "nothing to apply",
  };
  return { lines: put(next), last };
}

const clock = (ms: number) => { const t = Math.round(ms / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };

/** The summary drawer's and the ledger's data; `army` gives the board's soldiers, which keep their order. */
export function toFinish(s: FinishState, army: { id: string }[]): { summary?: Summary; ledger: LedgerLine[] } {
  const order = new Map(army.map((a, i) => [a.id, i]));
  const ledger: LedgerLine[] = [...s.lines].sort((a, b) => (order.get(a.soldier) ?? 99) - (order.get(b.soldier) ?? 99)).map((l) => ({
    soldier: l.soldier, briefs: l.briefs, answers: l.answers, peakK: Math.round(l.peakTokens / 1000), time: clock(l.ms),
    ...(l.reported !== undefined ? { costUsd: l.reported } : {}),
    outcome: l.estimated !== undefined ? { ...l.outcome, text: `${l.outcome.text} · estimate ${money(l.estimated)}` } : l.outcome,
  }));
  const l = s.last;
  if (!l) return { ledger };
  const worktrees = s.lines.filter((x) => x.write).map((x) => ({ soldier: x.soldier, line: x.write!.line }));
  return { ledger, summary: { from: l.soldier, report: l.usage, answered: l.answered, changes: l.changes, tests: "not reported", applied: l.applied, worktrees } };
}
