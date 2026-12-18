// Ink live wiring T2: folds post office events into the War Table's per-soldier cards and the pinned decision.
// Pure: the caller passes the clock. No I/O, no Ink. Runs beside fold.ts (T1) over the same events; it never changes it.
import type { OfficeEvent } from "../../v2/postOffice.js";
import type { TableCard, TableScene, PinnedCard } from "../ui/tableRows.js";
import type { Seg } from "../ui/layout.js";
import { safeText, type HandoffCard, type SoldierState } from "../ui/model.js";
import type { LiveView } from "./fold.js";

/** The gauge's bar when no event reports the model's window (C3: no post office event or army() row carries one today, so this is what runs); a `usage` event with a `contextWindow` replaces it for that soldier. */
export const WINDOW_TOKENS = 200_000;
const UNKNOWN = "unknown";
const MAX_TOOLS = 8;

interface Tool { id: string; name?: string; input?: unknown }
interface Approval { requestId: string; tool: string; command: string; atMs: number; at: string }
export interface CardSoldier {
  id: string;
  /** The session's working directory, from `opened`. */
  cwd?: string;
  /** Milliseconds the current turn began, when one is running. */
  turnStart?: number;
  tools: Tool[];
  tokens?: number;
  /** The model's context window in tokens, when a usage event reported it. */
  window?: number;
  /** A retry, cold-start or down line, in the order of its priority below. */
  retry?: string;
  cold: boolean;
  down?: string;
  /** PO-8: the turn is held past its end for work it started: the office's running line, its open tasks, and whether the owner was told. */
  hold?: Hold;
}
interface Hold { line?: string; tasks: number; noticed: boolean }
export interface CardsState { soldiers: CardSoldier[]; approvals: (Approval & { soldier: string })[] }
export const emptyCards = (): CardsState => ({ soldiers: [], approvals: [] });

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const text = (v: unknown, n = 60): string => { const s = str(v); return s ? clip(safeText(s).replace(/\s+/g, " "), n) : UNKNOWN; };

const find = (s: CardsState, id: string) => s.soldiers.find((x) => x.id === id);
const patch = (s: CardsState, id: string, change: Partial<CardSoldier>): CardsState => ({ ...s, soldiers: s.soldiers.map((x) => (x.id === id ? { ...x, ...change } : x)) });
const dropApprovals = (s: CardsState, id: string): CardsState => (s.approvals.some((a) => a.soldier === id) ? { ...s, approvals: s.approvals.filter((a) => a.soldier !== id) } : s);

/** A tool call may arrive whole (claude) or as fragments with one id (name first, input after): fragments are merged by id. */
function assemble(tools: Tool[], data: unknown): Tool[] {
  const d = obj(data);
  const id = str(d?.id) ?? "";
  const old = tools.find((t) => t.id === id);
  const name = str(d?.name);
  const input = d?.input;
  let merged: unknown = old?.input;
  if (input !== undefined) {
    if (typeof merged === "string" && typeof input === "string") merged = merged + input;
    else if (obj(merged) && obj(input)) merged = { ...obj(merged), ...obj(input) };
    else merged = input;
  }
  const next: Tool = { id, name: name ?? old?.name, input: merged };
  return [...tools.filter((t) => t.id !== id), next].slice(-MAX_TOOLS);
}

/** The tool's one-line label: its name and the file, command or url it works on. */
function toolLabel(t: Tool): string {
  let input = t.input;
  if (typeof input === "string") { try { input = JSON.parse(input); } catch { return text(t.name, 40); } }
  const i = obj(input);
  const hint = str(i?.file_path) ?? str(i?.path) ?? str(i?.command) ?? str(i?.url);
  const shown = hint && /[\\/]/.test(hint) && !/\s/.test(hint) ? hint.split(/[\\/]/).pop()! : hint;
  return `${text(t.name, 24)}${shown ? ` ${text(shown, 40)}` : ""}`;
}

/** A turn begins at `now` (a Monarch send, or the first stream event of a turn nobody marked). */
export function noteTurn(s: CardsState, id: string, now: number): CardsState {
  const me = find(s, id);
  return me && !me.down && me.turnStart === undefined ? patch(s, id, { turnStart: now }) : s;
}
/** The owner answered a decision: it leaves the pin. */
export function dropApproval(s: CardsState, soldier: string, requestId: string): CardsState {
  return s.approvals.some((a) => a.soldier === soldier && a.requestId === requestId)
    ? { ...s, approvals: s.approvals.filter((a) => !(a.soldier === soldier && a.requestId === requestId)) } : s;
}

const endTurn = (s: CardsState, id: string): CardsState => dropApprovals(patch(s, id, { turnStart: undefined, tools: [], retry: undefined, cold: false }), id);

/** PO-8's `background_work`: a hold begins or grows (its line is the whole running count), or ends with `ended`. */
function holdOf(me: CardSoldier, data: unknown): Hold | undefined {
  const d = obj(data);
  if (!d || d.ended === true) return undefined;
  const line = str(d.line);
  return { ...(line ? { line: text(line, 40) } : {}), tasks: Array.isArray(d.tasks) ? d.tasks.length : 0, noticed: me.hold?.noticed ?? false };
}

/** Fold one post office event. Only `opened` creates a card; an event for an unknown or closed soldier is dropped. */
export function foldCards(s: CardsState, ev: OfficeEvent, now: number, at = "--:--:--"): CardsState {
  const id = ev.soldier;
  const data = ev.data;
  if (!id) return ev.type === "shutdown" ? emptyCards() : s;
  if (ev.type === "opened") {
    const fresh: CardSoldier = { id, tools: [], cold: true, ...(str(obj(data)?.cwd) ? { cwd: text(obj(data)?.cwd, 80) } : {}) };
    return dropApprovals(find(s, id) ? { ...s, soldiers: s.soldiers.map((x) => (x.id === id ? fresh : x)) } : { ...s, soldiers: [...s.soldiers, fresh] }, id);
  }
  const me = find(s, id);
  if (!me) return s;
  switch (ev.type) {
    case "restarted": return patch(s, id, { down: undefined, cold: true, hold: undefined });
    case "session_closed": return dropApprovals({ ...s, soldiers: s.soldiers.filter((x) => x.id !== id) }, id);
    case "shutdown": return dropApprovals({ ...s, soldiers: s.soldiers.filter((x) => x.id !== id) }, id);
    case "closed": case "down": case "containment_failed": {
      // The office reports `down` before the turn's delivery or turn_end: the note stays until the soldier is restarted.
      const d = obj(data); const r = d?.reason ?? d?.message; const o = obj(r);
      return dropApprovals(patch(s, id, { down: text(o ? (str(o.message) ?? str(o.kind)) : r), turnStart: undefined, tools: [], retry: undefined, hold: undefined }), id);
    }
    default: break;
  }
  if (me.down) return s; // a late event does not revive a soldier that went down
  switch (ev.type) {
    case "text": case "thinking": return patch(noteTurn(s, id, now), id, { retry: undefined, cold: false });
    case "tool_call": return patch(noteTurn(s, id, now), id, { tools: assemble(me.tools, data), retry: undefined, cold: false });
    case "tool_result": {
      const rid = str(obj(data)?.tool_use_id) ?? str(obj(data)?.id); // claude sends the whole content part: tool_use_id
      // A result without an id clears the tool it most likely answers: the oldest running one.
      const tools = rid === undefined ? me.tools.slice(1) : me.tools.filter((t) => t.id !== rid);
      return patch(s, id, { tools });
    }
    case "usage": {
      const d = obj(data); const t = num(d?.contextTokens);
      const w = num(d?.contextWindow);
      // Review 203 C1: claude reports the window on its turn's usage (from the result's modelUsage), not on the main-loop one.
      if (d?.scope === "turn") return w ? patch(s, id, { window: w }) : s;
      return d?.scope === "main" && t !== undefined ? patch(s, id, { tokens: t, ...(w ? { window: w } : {}) }) : s;
    }
    case "notice": {
      const d = obj(data);
      // A retry is the CLI backing off, not a failure: a note, and the turn keeps running.
      if (d?.kind === "retry") return patch(noteTurn(s, id, now), id, { retry: text(d.message, 60) });
      // The office's one-time notice that the held work outlived its limit: the hold's note asks for the owner.
      return d?.kind === "background_processes" && me.hold ? patch(s, id, { hold: { ...me.hold, noticed: true } }) : s;
    }
    case "approval": {
      const req = obj(obj(data)?.request); const input = obj(req?.input);
      const rid = str(obj(data)?.request_id) ?? "";
      if (s.approvals.some((a) => a.soldier === id && a.requestId === rid)) return s;
      const cmd = str(input?.command) ?? str(input?.file_path) ?? str(input?.path) ?? str(input?.url);
      // The owner approves what is shown, so the command is never clipped (the table wraps it); no readable field shows the whole input.
      const shown = cmd ?? (input ? JSON.stringify(input) : undefined);
      const a = { soldier: id, requestId: rid, tool: text(req?.tool_name, 30), command: shown ? safeText(shown).replace(/<U\+000A>/g, " ⏎ ") : UNKNOWN, atMs: now, at };
      return { ...noteTurn(s, id, now), approvals: [...s.approvals, a] };
    }
    // C1: a mid-turn error (one unparseable line) is not the turn's end; only turn_end, delivery or down end it, so the pin stays.
    case "error": return patch(s, id, { retry: undefined });
    case "turn_end": {
      const t = num(obj(data)?.contextTokens);
      return endTurn(t !== undefined ? patch(s, id, { tokens: t }) : s, id);
    }
    case "delivery": return endTurn(patch(s, id, { hold: undefined }), id);
    case "background_work": return patch(s, id, { hold: holdOf(me, data) });
    default: return s; // raw, guard, audit...: no change to a card
  }
}

const two = (n: number): string => String(n).padStart(2, "0");
/** Minutes and seconds, `m:ss`; a clock that ran backwards reads 0:00. */
export function elapsed(fromMs: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - fromMs) / 1000));
  return `${Math.floor(sec / 60)}:${two(sec % 60)}`;
}

/** The held turn's words, the stop key first so a narrow card or tree line cuts the count rather than the key. */
function heldText(h: Hold): string {
  const tasks = h.tasks ? `${h.tasks} background task${h.tasks === 1 ? "" : "s"} open` : "";
  return `held · s stops: ${[h.line, tasks].filter(Boolean).join(", ") || "its work"}`;
}

/** SES-4: the card's choices once its handoff is ready (no accept without a summary), and its short form for a narrow card. */
export function handoffKeys(card: HandoffCard | undefined): { keys: string; short: string } {
  return card?.reason === undefined
    ? { keys: "a accept · e edit · g keep going", short: "a accept  e edit" }
    : { keys: `no summary (${card.reason}) · e edit · g keep going`, short: "e edit  g go on" };
}

function cardOf(x: CardSoldier, role: string, now: number, state?: SoldierState, handoff?: HandoffCard): TableCard {
  const held = x.hold && !x.down ? heldText(x.hold) : undefined;
  const ready = !x.down && state === "ready" ? handoffKeys(handoff) : undefined;
  const note: Seg | undefined = x.down ? { text: `down: ${x.down}`, tone: "dn" }
    : ready ? { text: ready.keys, tone: "wn", bold: true }
    : state === "prep" ? { text: "preparing handoff · messages held", tone: "ac" }
    : x.retry ? { text: `retrying: ${x.retry}`, tone: "wn" }
    : held ? { text: held, tone: x.hold!.noticed ? "wn" : "in" }
    : x.cold ? { text: "cold start", tone: "in" } : undefined;
  const tool = x.tools.length ? `${toolLabel(x.tools[x.tools.length - 1]!)}${x.tools.length > 1 ? ` +${x.tools.length - 1}` : ""}` : undefined;
  return {
    role: text(role, 20),
    ...(x.turnStart !== undefined ? { elapsed: elapsed(x.turnStart, now) } : {}),
    ...(tool ? { tool } : {}),
    ...(note ? { note } : {}),
    ...(ready ? { short: ready.short } : held ? { short: held } : {}),
    ...(x.tokens !== undefined ? { windowPct: Math.min(100, Math.round((x.tokens / (x.window ?? WINDOW_TOKENS)) * 100)) } : {}),
  };
}

/** What the table draws: a card for every soldier on the board, the first open decision pinned. `roles` maps soldier ids to their role. */
export function toScene(s: CardsState, live: LiveView, now: number, opts: { runId?: string; hint?: string; roles?: Record<string, string> } = {}): TableScene {
  const cards: Record<string, TableCard> = {};
  for (const sol of live.view.soldiers) {
    const x = find(s, sol.id);
    const role = opts.roles?.[sol.id] ?? UNKNOWN;
    cards[sol.id] = x ? cardOf(x, role, now, sol.state, live.view.handoffs.find((h) => h.soldier === sol.id)) : { role: text(role, 20) };
  }
  const a = s.approvals[0];
  const host = a ? live.view.soldiers.find((v) => v.id === a.soldier)?.host : undefined;
  const pinned: PinnedCard | undefined = a ? {
    soldier: a.soldier, asks: `${text(host, 20)} asks:`, worktree: find(s, a.soldier)?.cwd ?? UNKNOWN, askedAt: a.at, waiting: elapsed(a.atMs, now),
    question: `Run ${a.tool}?`, command: a.command, options: ["Allow once", "Allow for this session", "Reject"],
    source: `${text(host, 20)} own prompt, relayed unchanged`, hostNote: "", keys: "1-3 answer with the pane keys · esc later · the table keeps this card pinned",
  } : undefined;
  return {
    runId: opts.runId ?? UNKNOWN, hint: opts.hint ?? "", cards, briefs: live.briefs, messages: live.messages,
    ...(pinned ? { pinned, focus: pinned.soldier } : {}),
  };
}
