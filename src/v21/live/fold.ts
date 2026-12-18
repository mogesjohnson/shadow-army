// Ink live wiring T1: folds post office events into the data the War Table draws.
// Pure: no I/O, no clock, no Ink. The post office's types come in type-only; model.ts stays import-free for the mod.
import type { OfficeEvent } from "../../v2/postOffice.js";
import type { ArmyView, Briefs, Colour, Decision, HandoffCard, Message, Soldier, SoldierState } from "../ui/model.js";
import { safeText } from "../ui/model.js";
import { boundPolicyLine } from "../../v2/policyLine.js";

/** The window assumed when no event or army() row reports one (C3: none does today). */
const DEFAULT_WINDOW = 200_000;
/** Context tokens from which a working or idle soldier reads as "near handoff" in the default window: 75% of it. A soldier whose window is reported uses 75% of that. */
export const NEAR_TOKENS = 150_000;
const nearOf = (window: number | undefined): number => (window === undefined ? NEAR_TOKENS : Math.round(window * (NEAR_TOKENS / DEFAULT_WINDOW)));
const MAX_MESSAGES = 200;
const UNKNOWN = "unknown";
const COLOURS: Colour[] = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
/** The office's start lines about the soldier policy: each carries its own readable `message`. */
const POLICY_LINES = new Set(["policy", "soldier_policy", "policy_note"]);
const ANSWERS = ["1 yes", "2 yes, and don't ask again", "3 no"];

type Life = "closed" | "idle" | "work" | "down";
type Fault = { kind: "auth" | "err" | "handoff"; note: string };

/** One soldier as the events leave it. */
export interface FoldSoldier {
  id: string; name: string; cli: string; model: string;
  life: Life;
  /** The session the soldier's `opened` event named; events after `session_closed` are dropped. */
  session?: string;
  tokens: number;
  /** The model's context window, when a usage event or army() reported it. */
  window?: number;
  task: string;
  fault?: Fault;
  /** Why the soldier is down, when it is. */
  reason?: string;
  /** Set by `trust_wait`: the soldier is not restarted until the owner answers the trust card. */
  trust?: string;
  /** SES-4: its open handoff, from the office's `handoff` events, until the owner chooses; `reason` when no summary was written. */
  handoff?: { state: "prep" | "ready"; reason?: string };
}
export interface FoldDecision extends Decision { requestId: string }
export interface FoldState {
  soldiers: FoldSoldier[];
  decisions: FoldDecision[];
  handoffs: HandoffCard[];
  messages: Message[];
  sent: number;
  answered: number;
  /** The sum of CLI-reported costs; undefined until one is reported. Estimates are never added. */
  costUsd?: number;
}
export const emptyFold = (): FoldState => ({ soldiers: [], decisions: [], handoffs: [], messages: [], sent: 0, answered: 0 });

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const text = (v: unknown, n = 80): string => { const s = str(v); return s ? clip(safeText(s).replace(/\s+/g, " "), n) : UNKNOWN; };

const find = (s: FoldState, id: string): FoldSoldier | undefined => s.soldiers.find((x) => x.id === id);
const patch = (s: FoldState, id: string, change: Partial<FoldSoldier>): FoldState => ({ ...s, soldiers: s.soldiers.map((x) => (x.id === id ? { ...x, ...change } : x)) });
const push = (s: FoldState, m: Message): FoldState => ({ ...s, messages: [...s.messages, m].slice(-MAX_MESSAGES) });
const without = (s: FoldState, id: string, status: Message["status"] = "answered"): FoldState => ({
  ...s,
  decisions: s.decisions.filter((d) => d.soldier !== id),
  messages: s.decisions.some((d) => d.soldier === id)
    ? s.messages.map((m) => (m.from === id && m.kind === "ask" && m.status === "waiting" ? { ...m, status } : m)) : s.messages,
});

/** A turn begins: the soldier works, an earlier turn's fault and handoff card are done with. */
function beginTurn(s: FoldState, id: string, task: string): FoldState {
  return { ...patch(s, id, { life: "work", fault: undefined, task }), handoffs: s.handoffs.filter((h) => h.soldier !== id) };
}
/** A closed reason is a string (the office) or a NativeError (claude's `closed`): both go through the safe-text path. */
function reasonText(data: unknown): string {
  const d = obj(data); const r = d?.reason ?? d?.message;
  const o = obj(r);
  return text(o ? (str(o.message) ?? str(o.kind)) : r, 60);
}

/** A Monarch send the office does not echo as an event (the source calls this when it sends). */
export function noteSend(s: FoldState, soldier: string, brief: string, at = "--:--:--"): FoldState {
  const me = find(s, soldier);
  // The office logs `turn_started` but never emits it, so the send is the client's own sign a turn began.
  const next = me && (me.life === "idle" || me.life === "work") ? beginTurn(s, soldier, text(brief, 40)) : s;
  return push({ ...next, sent: next.sent + 1 }, { time: at, from: "monarch", to: soldier, kind: "brief", text: `brief "${text(brief, 40)}"`, status: "delivered" });
}
/** The owner answered a decision: it leaves the list. */
export function dropDecision(s: FoldState, soldier: string, requestId: string): FoldState {
  const gone = s.decisions.some((d) => d.soldier === soldier && d.requestId === requestId);
  if (!gone) return s;
  const left = s.decisions.filter((d) => !(d.soldier === soldier && d.requestId === requestId));
  const closed = left.every((d) => d.soldier !== soldier);
  const next = { ...s, decisions: left, messages: closed ? s.messages.map((m) => (m.from === soldier && m.kind === "ask" && m.status === "waiting" ? { ...m, status: "answered" as const } : m)) : s.messages };
  // Review 203 C2: the last open question answered clears a mid-turn error's display; the next turn's events set a new one.
  return closed && find(s, soldier)?.fault?.kind === "err" ? patch(next, soldier, { fault: undefined }) : next;
}

/** An `army()` answer: it wins over what was folded. Soldiers it no longer lists go; each listed one takes its life from it. */
export function withArmy(s: FoldState, army: unknown): FoldState {
  if (!Array.isArray(army)) return s;
  const soldiers: FoldSoldier[] = [];
  for (const raw of army) {
    const a = obj(raw); const id = str(a?.key) ?? str(a?.id);
    if (!a || !id) continue;
    const old = find(s, id);
    const window = num(a.contextWindow) || undefined;
    const life: Life = a.state === "down" ? "down" : a.state === "working" ? "work" : a.state === "idle" ? "idle" : "closed";
    const keep = old && life !== "closed" ? old : undefined;
    soldiers.push({
      id, name: text(a.name ?? id, 24), cli: text(a.cli, 24), model: text(a.model, 40), life,
      tokens: keep?.tokens ?? 0, ...(window ?? keep?.window ? { window: window ?? keep!.window } : {}), task: keep && life === "work" ? keep.task : "",
      ...(keep?.session ? { session: keep.session } : {}),
      ...(keep?.fault && life !== "idle" ? { fault: keep.fault } : {}),
      ...(keep?.trust && life !== "closed" && life !== "down" ? { trust: keep.trust } : {}), // a down soldier shows its reason, as the event path does
      ...(keep?.handoff && life !== "down" ? { handoff: keep.handoff } : {}), // SES-4: a card stays open over a restart until its closed event
      ...(life === "down" ? { reason: keep?.reason ?? UNKNOWN } : {}),
    });
  }
  const live = new Set(soldiers.filter((x) => x.life === "work" || x.life === "idle").map((x) => x.id));
  const turn = new Set(soldiers.filter((x) => x.life === "work").map((x) => x.id)); // a question is open only during a turn
  const decisions = s.decisions.filter((d) => turn.has(d.soldier));
  return { ...s, soldiers, decisions, handoffs: s.handoffs.filter((h) => live.has(h.soldier)) };
}

function fault(data: unknown): Fault {
  const e = obj(data); const kind = str(e?.kind); const msg = text(e?.message, 60);
  if (kind === "login_needed") return { kind: "auth", note: msg };
  if (kind === "context_overflow") return { kind: "handoff", note: msg };
  if (kind === "rate_limit") { const at = str(e?.resetAt); return { kind: "err", note: `rate limited${at ? `, resets ${text(at, 30)}` : ""}` }; }
  return { kind: "err", note: kind === "transport" || kind === "other" ? msg : `${UNKNOWN} error: ${msg}` };
}

function question(data: unknown): string {
  const req = obj(obj(data)?.request);
  const tool = text(req?.tool_name, 30);
  const input = obj(req?.input);
  const hint = str(input?.command) ?? str(input?.file_path) ?? str(input?.path) ?? str(input?.url);
  return `Run ${tool}?${hint ? ` ${text(hint, 60)}` : ""}`;
}

/** Fold one post office event. A soldier the army has not listed joins on `opened`; any other event for it, or for a closed one, is dropped. */
export function fold(s: FoldState, ev: OfficeEvent, at = "--:--:--"): FoldState {
  const id = ev.soldier;
  const data = ev.data;
  // ARM-9: the policy start lines come before any soldier opens (the office has no soldier on `policy`), so they log whatever the soldier's state.
  if (POLICY_LINES.has(ev.type)) { const line = str(obj(data)?.message); return line ? push(s, { time: at, from: "office", to: "monarch", kind: "summary", text: boundPolicyLine(safeText(line)), status: "delivered" }) : s; }
  if (!id) return ev.type === "shutdown" ? { ...s, soldiers: s.soldiers.map((x) => ({ ...x, life: "closed" as Life })), decisions: [], handoffs: [] } : s;
  let me = find(s, id);
  if (ev.type === "opened") {
    const session = str(obj(data)?.session);
    const next: FoldSoldier = { ...(me ?? { id, name: id, cli: UNKNOWN, model: UNKNOWN, tokens: 0, task: "" }), life: "idle", tokens: 0, task: "", ...(session ? { session } : {}) };
    delete next.fault; delete next.reason; delete next.trust; delete next.handoff;
    return without({ ...s, soldiers: me ? s.soldiers.map((x) => (x.id === id ? next : x)) : [...s.soldiers, next] }, id);
  }
  if (!me || me.life === "closed") return s; // late for a closed or unknown session
  switch (ev.type) {
    case "text": case "thinking": case "tool_call": {
      // The first stream event of a turn that no send marked (a turn the Monarch did not start from here) begins it.
      if (me.life === "down") return s; // a late event does not revive a soldier that went down
      let n = me.life === "idle" ? beginTurn(s, id, "") : s;
      if (ev.type === "tool_call") n = patch(n, id, { task: text(obj(data)?.name, 40) });
      else if (me.life === "work" && me.fault?.kind === "err") n = patch(n, id, { fault: undefined });
      return n;
    }
    case "tool_result": return patch(s, id, { task: "" });
    case "usage": {
      const d = obj(data); const t = num(d?.contextTokens);
      const w = num(d?.contextWindow);
      // Review 203 C1: claude reports the window on its turn's usage (from the result's modelUsage), not on the main-loop one.
      if (d?.scope === "turn") return w ? patch(s, id, { window: w }) : s;
      return d?.scope === "main" && t !== undefined ? patch(s, id, { tokens: t, ...(w ? { window: w } : {}) }) : s;
    }
    case "approval": {
      const rid = str(obj(data)?.request_id);
      const q = question(data);
      if (rid && s.decisions.some((d) => d.requestId === rid)) return s;
      const d: FoldDecision = { id: rid ?? `${id}:${s.decisions.length}`, requestId: rid ?? "", soldier: id, question: q, answers: ANSWERS };
      return push({ ...s, decisions: [...s.decisions, d] }, { time: at, from: id, to: "you", kind: "ask", text: `asks: ${q}`, status: "waiting" });
    }
    case "error": {
      const f = fault(data);
      // C1: a mid-turn error does not end the turn, so an open question stays; turn_end, delivery or down close it.
      const n = patch(s, id, { fault: f });
      return f.kind === "handoff"
        ? { ...n, handoffs: [...n.handoffs.filter((h) => h.soldier !== id), { soldier: id, tokensK: Math.round(me.tokens / 1000), summary: f.note }] } : n;
    }
    case "turn_end": {
      const r = obj(data); const t = num(r?.contextTokens);
      return without(patch(s, id, { ...(me.life === "down" ? {} : { life: "idle" as Life }), task: "", ...(t !== undefined ? { tokens: t } : {}) }), id);
    }
    case "delivery": {
      // One delivery per turn: cost is summed here only (turn_end carries the same result).
      const r = obj(obj(data)?.result); const u = obj(r?.usage); const cost = num(u?.costUsd);
      const reported = cost !== undefined && u?.costSource !== "native_cli_estimate";
      const answered = obj(data)?.state === "answered";
      const sum = text(r?.summary ?? r?.text, 60);
      const n = patch(without({ ...s, answered: s.answered + 1, ...(reported ? { costUsd: (s.costUsd ?? 0) + cost } : {}) }, id), id, { ...(me.life === "down" ? {} : { life: "idle" as Life }), task: "" });
      return push(n, { time: at, from: id, to: "monarch", kind: "summary", text: answered ? `summary · ${sum}` : `interrupted · ${sum}`, status: answered ? "answered" : "delivered" });
    }
    case "closed": case "down":
      // The stream died or the soldier went down; a turn without turn_end ends here, and its open questions with it.
      return without(patch(s, id, { life: "down", task: "", reason: reasonText(data), trust: undefined }), id, "delivered");
    // Review 299 C1: PO-8 holds the turn after its turn_end, and the office still calls it working until delivery.
    case "background_work": return me.life === "down" || obj(data)?.ended === true ? s : patch(s, id, { life: "work" });
    case "handoff": {
      // SES-4: preparing, then ready (needs the owner, so it joins the list), then closed by the owner's choice or the session's end.
      const d = obj(data); const others = s.handoffs.filter((h) => h.soldier !== id);
      if (d?.state === "preparing handoff") return { ...patch(s, id, { handoff: { state: "prep" } }), handoffs: others };
      if (d?.state === "closed") return { ...patch(s, id, { handoff: undefined }), handoffs: others };
      if (d?.state !== "handoff ready") return s;
      const reason = str(d.reason) ? text(d.reason, 60) : undefined;
      const card: HandoffCard = { soldier: id, tokensK: Math.round(me.tokens / 1000), summary: reason ? `no summary: ${reason}` : "handoff summary saved", ...(reason ? { reason } : {}) };
      return { ...patch(s, id, { handoff: { state: "ready", ...(reason ? { reason } : {}) } }), handoffs: [...others, card] };
    }
    case "restarted": return patch(s, id, { life: "idle", reason: undefined, trust: undefined });
    case "trust_wait": return patch(s, id, { trust: str(obj(data)?.line) ? text(obj(data)?.line, 60) : "waiting for you to trust this folder" });
    case "session_closed": case "shutdown": return without(patch(s, id, { life: "closed", task: "", fault: undefined, reason: undefined }), id, "delivered");
    case "containment_failed": return without(patch(s, id, { life: "down", reason: text(obj(data)?.message, 60) }), id, "delivered");
    default: return s; // notice (retry), raw, thinking, guard, audit...: no change to the board
  }
}

/** The state the board shows for one soldier (cold, start and prep need more than the events carry). */
export function stateOf(x: FoldSoldier, waiting: boolean): SoldierState {
  if (x.life === "closed") return "off";
  if (x.life === "down") return "down";
  if (x.trust) return "held"; // not restarted until the owner answers the trust card
  if (x.fault?.kind === "auth") return "auth";
  if (waiting) return "wait"; // review 203 C2: an open question wins over a mid-turn error; answering it clears the fault (dropDecision)
  if (x.fault?.kind === "err") return "err";
  if (x.fault?.kind === "handoff" || x.handoff?.state === "ready") return "ready";
  if (x.handoff?.state === "prep") return "prep";
  if (x.tokens >= nearOf(x.window)) return "near";
  return x.life === "work" ? "work" : "idle";
}

/** SES-4: the board's task line while a handoff is open. */
const handoffNote = (h: FoldSoldier["handoff"]): string | undefined =>
  !h ? undefined : h.state === "prep" ? "writing its handoff summary; messages held" : h.reason ? `no handoff summary: ${h.reason}` : "handoff summary saved";

export interface LiveView { view: ArmyView; messages: Message[]; briefs: Briefs }
/** The board's data. The cards (TableScene) are T2's. */
export function toView(s: FoldState, width: number, ascii = false): LiveView {
  const soldiers: Soldier[] = s.soldiers.map((x, i) => {
    const state = stateOf(x, s.decisions.some((d) => d.soldier === x.id));
    const note = x.trust ?? x.fault?.note ?? (x.life === "down" ? x.reason : undefined) ?? handoffNote(x.handoff);
    return {
      id: x.id, name: x.name, tag: x.name.slice(0, 2).replace(/^./, (c) => c.toUpperCase()), colour: COLOURS[i % COLOURS.length]!,
      host: x.cli, queued: 0, model: x.model, state, tokensK: Math.round(x.tokens / 1000),
      task: note ?? (state === "off" ? "not started" : x.task || (state === "idle" ? "idle" : "")),
    };
  });
  const briefs: Briefs = { sent: s.sent, answered: s.answered, queued: 0, ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}) };
  return { view: { soldiers, decisions: s.decisions.map(({ requestId: _r, ...d }) => d), handoffs: s.handoffs, width, ascii }, messages: s.messages, briefs };
}
