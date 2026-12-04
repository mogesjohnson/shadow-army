// Ink live wiring T3: the source the v2.1 app draws from. It owns one post office through OfficeClient (live mode),
// folds its events (fold.ts) and redraws at most once per batch; a fixture source runs the same code on recorded events.
import { OfficeClient } from "../../v2/client.js";
import type { OfficeEvent } from "../../v2/postOffice.js";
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
  let state = emptyFold();
  let office: Office | undefined;
  let closed = false;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  let refreshing: Promise<void> | undefined;
  let again = false;
  let closing: Promise<void> | undefined;

  const flush = () => { timer = undefined; if (!closed) for (const l of listeners) l(state); };
  const redraw = () => { if (!closed && !timer) timer = setTimeout(flush, redrawMs); };
  const accept = (soldier: string) => {
    const brief = pending.get(soldier);
    if (brief === undefined) return;
    pending.delete(soldier);
    state = noteSend(state, soldier, brief, now());
  };
  const refresh = (): Promise<void> => {
    if (refreshing) { again = true; return refreshing; }
    refreshing = (async () => {
      do {
        again = false;
        const army = await office!.request({ action: "army" }).catch(() => undefined);
        if (closed || ended || army === undefined) return;
        state = withArmy(state, army); redraw();
      } while (again);
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  };
  const wire: Wire = {
    event(e) {
      if (closed || ended) return;
      if (e.soldier && !REFRESH.has(e.type)) accept(e.soldier);
      if (e.type === "approval") { const d = obj(e.data); if (typeof d?.request_id === "string") requests.set(d.request_id, d.request); }
      state = fold(state, e, now());
      redraw();
      if (REFRESH.has(e.type)) void refresh();
    },
    exit(line) {
      if (closed || ended) return;
      ended = true; pending.clear(); requests.clear();
      state = { ...state, decisions: [], handoffs: [], soldiers: state.soldiers.map((x) => ({ ...x, life: "down" as const, reason: line })) };
      if (timer) clearTimeout(timer);
      flush();
    },
  };
  const live = (): Office => {
    if (closed || ended || !office) throw new Error("the post office is closed");
    return office;
  };
  const onSigint = () => { void source.close().finally(() => (options.exit ?? process.exit)(130)); };

  const source: Source = {
    async start() {
      if (office) throw new Error("the source has already started");
      office = connect(wire);
      if (options.sigint) process.once("SIGINT", onSigint);
      try {
        state = withArmy(state, await office.request({ action: "army" }));
      } catch (error) {
        await source.close();
        const text = error instanceof Error ? error.message : String(error);
        throw /already running|still closing/.test(text) ? new Error(`${LOCK_HELD} · ${text}`) : error;
      }
      return state;
    },
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(soldier, text) {
      const o = live();
      if (pending.has(soldier)) throw new Error(`${soldier} already has a send waiting`);
      pending.set(soldier, text);
      try {
        // An accepted send shows itself by its turn's first event (wire.event); a refusal rejects before any.
        return await o.request({ action: "send", soldier, text });
      } finally { pending.delete(soldier); }
    },
    async answer(soldier, requestId, n) {
      await live().request({ action: "approval", soldier, requestId, response: nativeAnswer(requests.get(requestId), n) });
      requests.delete(requestId);
      if (!closed && !ended) { state = dropDecision(state, soldier, requestId); redraw(); }
    },
    async interrupt(soldier) { await live().request({ action: "interrupt", soldier }); },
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
    onEvent: (e) => wire.event(e),
    onExit: ({ code, signal }) => wire.exit(`post office exited (${signal ?? `code ${code}`})`),
  }), { sigint: true, ...options });
}

/** The fixture source: `army` answers the given army, the events replay once at start, and commands change nothing. */
export function fixtureSource(army: unknown, events: OfficeEvent[], options: SourceOptions = {}): Source {
  return createSource((wire) => {
    setTimeout(() => events.forEach((e) => wire.event(e)), 0);
    return { request: async (c) => (c.action === "army" ? army : { ok: true }) as never, close: async () => {} };
  }, options);
}
