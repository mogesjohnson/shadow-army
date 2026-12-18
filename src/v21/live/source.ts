// Ink live wiring T3: the source the v2.1 app draws from. It owns one post office through OfficeClient (live mode),
// folds its events (fold.ts) and redraws at most once per batch; a fixture source runs the same code on recorded events.
import { OfficeClient } from "../../v2/client.js";
import { readTrustAnswer, type TrustRow } from "../../v2/cli.js";
import type { HandoffChoice, HandoffView, OfficeEvent } from "../../v2/postOffice.js";
import { dropDecision, emptyFold, fold, noteSend, withArmy, type FoldState } from "./fold.js";

/** Events folded within this window reach the screen as one redraw. */
export const REDRAW_MS = 50;
/** Events after which `army()` is asked again: its answer wins over what was folded. */
const REFRESH = new Set(["opened", "down", "restarted", "session_closed", "shutdown"]);
export const LOCK_HELD = "the post office is already running in this folder (the Claude Code mod or another sa holds .shadow/v2/post-office.lock); close it, or start with --fixtures";
const DECLINED = "The owner declined this request.";

/** What a source talks to: OfficeClient, or recorded fixtures. */
export interface Office {
  request<T = unknown>(command: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}
export interface Wire { event(e: OfficeEvent): void; exit(line: string): void }
/** The owner's answer to a decision card: 1 yes, 2 yes and don't ask again, 3 no. */
export type Answer = 1 | 2 | 3;
/** The post office's trust card (ARM-7): its identity and the rows the owner is asked about. */
export interface TrustCard { card: string; rows: TrustRow[] }

export interface Source {
  /** Starts the office and takes the first `army()`; rejects with LOCK_HELD when another owner holds the office. */
  start(): Promise<FoldState>;
  state(): FoldState;
  /** Called once per redraw batch; returns the unsubscribe. */
  subscribe(listener: (s: FoldState) => void): () => void;
  /** Resolves with the turn's result when it ends; a refused send rejects and changes nothing. */
  send(soldier: string, text: string): Promise<unknown>;
  answer(soldier: string, requestId: string, n: Answer): Promise<void>;
  interrupt(soldier: string): Promise<void>;
  /** SES-4: the soldier's open handoff card as the office holds it, with its summary; null when none is open. */
  handoff(soldier: string): Promise<HandoffView | null>;
  /** SES-4: the owner's choice on the card; an edit sends the owner's summary. The office refuses a choice the card does not offer. */
  chooseHandoff(soldier: string, choice: HandoffChoice, summary?: string): Promise<void>;
  /** The trust card the office waits on; while it is set the army is not asked again, and nothing is started. */
  trust(): TrustCard | undefined;
  /** The owner typed the trust answer: sends the post office's own `trust` request for the shown card, then asks `army` once. A refusal rejects and the card stays (a stale one is replaced by the office's current card). */
  acceptTrust(): Promise<void>;
  /** The exit line once the office has ended without being closed. */
  lost(): string | undefined;
  /** Ends the office; every event after it is ignored. */
  close(): Promise<void>;
}

export interface SourceOptions {
  redrawMs?: number;
  /** The time each folded line shows, HH:MM:SS. */
  now?: () => string;
  /** Close on SIGINT, then exit 130 (`exit`, for tests). */
  sigint?: boolean;
  exit?: (code: number) => void;
  /** Sees every event after it is accepted, before the redraw: the app folds its cards (cards.ts) from the same stream. */
  tap?: (e: OfficeEvent) => void;
}

const clock = () => new Date().toTimeString().slice(0, 8);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/** Claude's native can_use_tool answer (src/v2/claude.ts respondApproval): passed through, never rebuilt. */
export function nativeAnswer(request: unknown, n: Answer): Record<string, unknown> {
  if (n === 3) return { behavior: "deny", message: DECLINED };
  const r = obj(request);
  const updatedInput = obj(r?.input) ?? {};
  const rules = n === 2 && Array.isArray(r?.permission_suggestions) && r.permission_suggestions.length ? { updatedPermissions: r.permission_suggestions } : {};
  return { behavior: "allow", updatedInput, ...rules };
}

export function createSource(connect: (wire: Wire) => Office, options: SourceOptions = {}): Source {
  const now = options.now ?? clock;
  const redrawMs = options.redrawMs ?? REDRAW_MS;
  const listeners = new Set<(s: FoldState) => void>();
  const requests = new Map<string, unknown>();
  /** Soldiers whose send the office has not yet shown it accepted, with the brief to note once it has. */
  const pending = new Map<string, string>();
  /** Soldiers with a send whose reply has not come: a second send is refused here, so a refused one never reaches noteSend. */
  const inflight = new Set<string>();
  /** Folded events so far; each open question remembers the count it arrived at, so a slower army() answer keeps it. */
  let seq = 0;
  const askedAt = new Map<string, number>();
  let state = emptyFold();
  let office: Office | undefined;
  let closed = false;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  let refreshing: Promise<void> | undefined;
  let again = false;
  let closing: Promise<void> | undefined;
  let trust: TrustCard | undefined;
  let exitLine: string | undefined;

  const flush = () => {
    timer = undefined;
    if (!closed) for (const l of listeners) { try { l(state); } catch { /* one listener's failure never stops the others */ } }
  };
  const redraw = () => { if (!closed && !timer) timer = setTimeout(flush, redrawMs); };
  const accept = (soldier: string) => {
    const brief = pending.get(soldier);
    if (brief === undefined) return;
    pending.delete(soldier);
    state = noteSend(state, soldier, brief, now());
  };
  /** An `army` answer that is the trust card: it is held, and no soldier is listed meanwhile. Anything else clears the card. */
  const takeTrust = (answer: unknown): boolean => {
    const t = readTrustAnswer(answer)?.trust;
    trust = t;
    return t !== undefined;
  };
  const refresh = (force = false): Promise<void> => {
    // While the office waits on the owner's trust, every `army` would pay the gate again for the same card.
    if (trust && !force) return Promise.resolve();
    if (refreshing) { again = true; return refreshing; }
    refreshing = (async () => {
      do {
        again = false;
        const asked = seq;
        const army = await office!.request({ action: "army" }).catch(() => undefined);
        if (closed || ended || army === undefined) return;
        let carded = false;
        try { carded = takeTrust(army); } catch { return; }
        if (carded) { redraw(); return; }
        // A question that arrived after army() was asked is newer than its answer: keep it while its soldier is up.
        const fresh = state.decisions.filter((d) => (askedAt.get(d.requestId) ?? 0) > asked);
        state = withArmy(state, army);
        const up = new Set(state.soldiers.filter((x) => x.life === "work" || x.life === "idle").map((x) => x.id));
        const kept = fresh.filter((d) => up.has(d.soldier) && !state.decisions.some((o) => o.requestId === d.requestId));
        if (kept.length) state = { ...state, decisions: [...state.decisions, ...kept] };
        redraw();
      } while (again);
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  };
  const wire: Wire = {
    event(e) {
      if (closed || ended) return;
      if (e.soldier && !REFRESH.has(e.type)) accept(e.soldier);
      seq++;
      if (e.type === "approval") { const d = obj(e.data); if (typeof d?.request_id === "string") { requests.set(d.request_id, d.request); askedAt.set(d.request_id, seq); } }
      if (e.type === "trust_card") { const d = obj(e.data); try { takeTrust({ trust: { card: d?.card, rows: d?.rows } }); } catch { /* a card that cannot be shown is not shown */ } }
      state = fold(state, e, now());
      if (options.tap) { try { options.tap(e); } catch { /* a tap's failure never stops the source */ } }
      for (const id of requests.keys()) if (!state.decisions.some((d) => d.requestId === id)) { requests.delete(id); askedAt.delete(id); }
      redraw();
      if (e.type === "trust_accepted" && trust && obj(e.data)?.card === trust.card) { trust = undefined; void refresh(true); }
      else if (REFRESH.has(e.type)) void refresh();
    },
    exit(line) {
      if (closed || ended) return;
      ended = true; exitLine = line; trust = undefined; pending.clear(); requests.clear(); askedAt.clear();
      state = { ...state, decisions: [], handoffs: [], soldiers: state.soldiers.map((x) => ({ ...x, life: "down" as const, reason: line })) };
      if (timer) clearTimeout(timer);
      flush();
    },
  };
  const live = (): Office => {
    if (closed || ended || !office) throw new Error("the post office is closed");
    return office;
  };
  const onSigint = () => { void source.close().catch(() => {}).finally(() => (options.exit ?? process.exit)(130)); };

  const source: Source = {
    async start() {
      if (office || closed) throw new Error("the source has already started");
      office = connect(wire);
      if (options.sigint) process.once("SIGINT", onSigint);
      try {
        const army = await office.request({ action: "army" });
        if (!takeTrust(army)) state = withArmy(state, army);
      } catch (error) {
        await source.close();
        const text = error instanceof Error ? error.message : String(error);
        throw /already running|still closing/.test(text) ? new Error(`${LOCK_HELD} · ${text}`) : error;
      }
      return state;
    },
    state: () => state,
    trust: () => trust,
    lost: () => exitLine,
    async acceptTrust() {
      const t = trust;
      if (!t) throw new Error("no trust card is waiting");
      const hashes = t.rows.flatMap((row) => row.kind === "file" ? [row.hash] : []);
      try {
        await live().request({ action: "trust", card: t.card, hashes });
      } catch (error) {
        // A card from before a restart, or one whose files changed: the office's current card (or army) replaces it.
        if (/no longer the one waiting|not the ones the trust card showed/.test(String(error)) && !closed && !ended) void refresh(true);
        throw error;
      }
      // Its trust_accepted event may have cleared the card and asked army already: ask once, not twice.
      if (!closed && !ended && trust === t) { trust = undefined; await refresh(true); }
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(soldier, text) {
      const o = live();
      if (inflight.has(soldier)) throw new Error(`${soldier} already has a send waiting`);
      inflight.add(soldier); pending.set(soldier, text);
      try {
        // An accepted send shows itself by its turn's first event (wire.event); a refusal rejects before any.
        const reply = await o.request({ action: "send", soldier, text });
        // The events come over stdout and the reply over HTTP: a reply that wins the race is still an accepted send.
        if (!closed && !ended) { accept(soldier); redraw(); }
        return reply;
      } finally { pending.delete(soldier); inflight.delete(soldier); }
    },
    async answer(soldier, requestId, n) {
      const request = requests.get(requestId);
      // Never allow with an input the card did not show.
      if (request === undefined && n !== 3) throw new Error(`no open request ${requestId}`);
      try {
        await live().request({ action: "approval", soldier, requestId, response: nativeAnswer(request, n) });
      } catch (error) {
        // Claude cancelled it on its side (control_cancel_request emits no event): the card goes.
        if (/no longer open/.test(String(error)) && !closed && !ended) { state = dropDecision(state, soldier, requestId); redraw(); }
        throw error;
      }
      requests.delete(requestId);
      if (!closed && !ended) { state = dropDecision(state, soldier, requestId); redraw(); }
    },
    async interrupt(soldier) { await live().request({ action: "interrupt", soldier }); },
    handoff: (soldier) => live().request<HandoffView | null>({ action: "handoff", soldier }),
    async chooseHandoff(soldier, choice, summary) { await live().request({ action: "handoff_choice", soldier, choice, ...(summary === undefined ? {} : { summary }) }); },
    close() {
      return closing ??= (async () => {
        closed = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
        process.removeListener("SIGINT", onSigint);
        listeners.clear();
        await office?.close();
      })();
    },
  };
  return source;
}

/** The live source: its own post office, as `sa live` has (src/v2/cli.ts). */
export function liveSource(cwd: string, options: SourceOptions & { command?: { file: string; args: string[] } } = {}): Source {
  return createSource((wire) => new OfficeClient({
    cwd, command: options.command,
    // SES-4 (review 315 C1): the War Table answers the handoff card (a, e, g), so its office holds a soldier past the line.
    handoffHold: true,
    onEvent: (e) => wire.event(e),
    onExit: ({ code, signal }) => wire.exit(`post office exited (${signal ?? `code ${code}`})`),
  }), { sigint: true, ...options });
}

/** The fixture source: `army` answers the given army, the events replay once at start, and commands change nothing. */
export function fixtureSource(army: unknown, events: OfficeEvent[], options: SourceOptions = {}): Source {
  return createSource((wire) => {
    const replay = setTimeout(() => events.forEach((e) => wire.event(e)), 0);
    return { request: async (c) => (c.action === "army" ? army : { ok: true }) as never, close: async () => { clearTimeout(replay); } };
  }, options);
}
