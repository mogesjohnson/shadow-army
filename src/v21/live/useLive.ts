// Ink live wiring T4: what the app holds over a source. The model folds the cards (cards.ts) from the source's own events,
// turns the board and cards into one scene, and carries the owner's keys (answer a pinned decision, stop a turn) to the office.
import { useEffect, useState } from "react";
import { TRUST_ANSWER } from "../../v2/cli.js";
import type { OfficeEvent } from "../../v2/postOffice.js";
import { safeText, type ArmyView } from "../ui/model.js";
import type { LedgerLine } from "../ui/ledgerRows.js";
import type { Summary } from "../ui/summaryRows.js";
import type { TableScene } from "../ui/tableRows.js";
import { TRUST_HINT, type TrustScene } from "../ui/trustRows.js";
import { dropApproval, emptyCards, foldCards, handoffKeys, toScene } from "./cards.js";
import { emptyFinish, foldFinish, toFinish } from "./finish.js";
import { toView } from "./fold.js";
import type { Answer, Source } from "./source.js";

export const HINT = "n needs you · 1-3 answer · s stop (pinned, else held, else the working one) · t summary · q quit";
const TICK_MS = 1000;
const clockText = () => new Date().toTimeString().slice(0, 8);

export interface LiveScene { view: ArmyView; scene: TableScene }
export interface LiveModel {
  /** Starts the office; rejects with the lock-held message when another owner has it. */
  start(): Promise<void>;
  scene(width: number): LiveScene;
  /** The summary of the last answer and the ledger, from the office's deliveries; no summary before the first. */
  finish(): { summary?: Summary; ledger: LedgerLine[] };
  /** Clears a notice (a refusal, "stopped iron"), so the key hint comes back; the app calls it on the next key. */
  dismiss(): void;
  subscribe(listener: () => void): () => void;
  /** The trust card while the post office waits for the owner (nothing is started and the army is not asked again), with its last words; `typed` is the owner's line so far. */
  trust(typed?: string): TrustScene | undefined;
  /** The owner's typed line: only exactly "Trust these files" sends the office's trust request; returns what went wrong or was not accepted. */
  answerTrust(line: string): Promise<string | undefined>;
  /** 1-3 on the pinned decision; returns what went wrong, if anything. */
  answer(n: Answer): Promise<string | undefined>;
  /** Interrupts the working soldier; its queue stays. */
  stop(): Promise<string | undefined>;
  /** SES-4: a (accept) or g (keep going) on the first ready handoff card; returns what went wrong or what happened. */
  handoff(choice: "accept" | "keep going"): Promise<string | undefined>;
  /** SES-4: e on the first ready card: its summary as one line to edit (a line break shows as ⏎); undefined, with a notice, when it can't. */
  startEdit(): Promise<{ soldier: string; text: string } | undefined>;
  /** SES-4: the owner's edited line: the soldier's fresh session starts with it. */
  edit(soldier: string, line: string): Promise<string | undefined>;
  close(): Promise<void>;
}

/** `make` builds the source with the model's tap, so cards fold from the same events as the board. */
export function openLive(make: (tap: (e: OfficeEvent) => void) => Source, clock: () => number = Date.now): LiveModel {
  let cards = emptyCards();
  let finish = emptyFinish();
  let notice: string | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const l of listeners) { try { l(); } catch { /* one listener never stops the others */ } } };
  const source = make((e) => { cards = foldCards(cards, e, clock(), clockText()); finish = foldFinish(finish, e, clock()); });
  source.subscribe(notify);
  /** The pinned decisions the office still holds: a cancelled or exited one is gone from the fold, so it leaves the pin too. */
  const open = () => {
    const held = new Set(source.state().decisions.map((d) => d.requestId));
    return cards.approvals.filter((a) => held.has(a.requestId));
  };
  const say = (text: string | undefined) => { notice = text; notify(); return text; };
  const failure = (e: unknown) => (e instanceof Error ? e.message : String(e));
  /** SES-4: the card the a, e and g keys answer: the first ready one, which the hint names. */
  const ready = () => source.state().handoffs[0];

  return {
    async start() { await source.start(); },
    scene(width) {
      const live = toView(source.state(), width);
      const card = ready();
      const hint = notice ?? source.lost() ?? (card ? `${card.soldier}'s handoff: ${handoffKeys(card).keys} · ${HINT}` : HINT);
      const scene = toScene({ ...cards, approvals: open() }, live, clock(), { hint });
      // The office can exit without an event: a soldier the board shows down keeps no running clock or tool on its card.
      for (const s of live.view.soldiers) {
        const c = scene.cards[s.id];
        if (s.state === "down" && c) scene.cards[s.id] = { role: c.role, note: { text: `down: ${s.task}`, tone: "dn" } };
      }
      return { view: live.view, scene };
    },
    finish: () => toFinish(finish, source.state().soldiers),
    dismiss() { if (notice !== undefined) say(undefined); },
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l); }; },
    trust(typed = "") {
      const t = source.trust();
      return t ? { rows: t.rows, typed, hint: notice ?? TRUST_HINT } : undefined;
    },
    async answerTrust(line) {
      if (!source.trust()) return undefined;
      if (line !== TRUST_ANSWER) return say(line === "" ? "an empty line accepts nothing; the army keeps waiting" : `that is not exactly "${TRUST_ANSWER}"; nothing was accepted`);
      try { await source.acceptTrust(); } catch (e) { return say(`could not trust: ${failure(e)}`); }
      return say(undefined);
    },
    async answer(n) {
      const a = open()[0];
      if (!a) return undefined;
      try {
        await source.answer(a.soldier, a.requestId, n);
      } catch (e) {
        // Claude cancelled it on its side: the card goes; any other refusal keeps it and says why.
        if (!/no longer open/.test(failure(e))) return say(`could not answer: ${failure(e)}`);
      }
      cards = dropApproval(cards, a.soldier, a.requestId);
      return say(undefined);
    },
    async stop() {
      // The pinned soldier, else the only one working: with several working and none pinned, an interrupt cannot be undone, so none is guessed.
      // Review 299 C1: a held turn's card says "s stops", so the one held soldier comes before any other working one.
      const soldiers = source.state().soldiers;
      const working = soldiers.filter((x) => x.life === "work").map((x) => x.id);
      // A hold the office's exit or a down left on the card is not stoppable: only a soldier the board still has live counts.
      const live = new Set(soldiers.filter((x) => x.life === "work" || x.life === "idle").map((x) => x.id));
      const held = cards.soldiers.filter((x) => x.hold && !x.down && live.has(x.id)).map((x) => x.id);
      const pin = open()[0]?.soldier;
      // A held card promises s stops it: a question pinned on another soldier makes the target ambiguous, so none is guessed.
      if (pin && held.length && !held.includes(pin)) return say(`${held[0]} is held and ${pin} is pinned; answer ${pin}'s question before stopping`);
      const id = pin ?? (held.length ? (held.length === 1 ? held[0] : undefined) : working.length === 1 ? working[0] : undefined);
      if (!working.length && !held.length) return say("no soldier is working");
      if (!id) return say(held.length > 1 ? `${held.length} soldiers are held for background work, so none is guessed` : `${working.length} soldiers are working; pin one (answer its question) before stopping`);
      try { await source.interrupt(id); } catch (e) { return say(`could not stop ${id}: ${failure(e)}`); }
      return say(`stopped ${id}`);
    },
    async handoff(choice) {
      const card = ready();
      if (!card) return undefined;
      try { await source.chooseHandoff(card.soldier, choice); } catch (e) { return say(`could not ${choice === "accept" ? "accept" : "keep going on"} ${card.soldier}'s handoff: ${failure(e)}`); }
      return say(choice === "accept" ? `${card.soldier} started a fresh session with its summary` : `${card.soldier} keeps going; it is asked again after 20k more`);
    },
    async startEdit() {
      const card = ready();
      if (!card) return undefined;
      let view;
      try { view = await source.handoff(card.soldier); } catch (e) { say(`could not read ${card.soldier}'s handoff: ${failure(e)}`); return undefined; }
      if (view?.state !== "handoff ready") { say(`${card.soldier} has no handoff ready to edit`); return undefined; }
      // The CLI wrote it: its control and format characters show as <U+XXXX>, as everywhere in the pane, never reach the terminal raw.
      return { soldier: card.soldier, text: safeText((view.summary ?? "").replace(/\r?\n/g, " ⏎ ")) };
    },
    async edit(soldier, line) {
      const summary = line.replace(/ ?⏎ ?/g, "\n").trim();
      if (!summary) return say("an empty summary starts nothing; the card stays");
      try { await source.chooseHandoff(soldier, "edit", summary); } catch (e) { return say(`could not start ${soldier} with your summary: ${failure(e)}`); }
      return say(`${soldier} started a fresh session with your summary`);
    },
    close: () => source.close(),
  };
}

/** The scene at this width, redrawn on the source's batches and once a second for the elapsed clocks. */
export function useLive(model: LiveModel, width: number): LiveScene {
  const [, setTick] = useState(0);
  useEffect(() => {
    const redraw = () => setTick((n) => n + 1);
    const off = model.subscribe(redraw);
    const timer = setInterval(redraw, TICK_MS);
    return () => { off(); clearInterval(timer); };
  }, [model]);
  return model.scene(width);
}
