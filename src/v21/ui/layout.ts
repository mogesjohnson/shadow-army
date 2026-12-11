// Pure layout for the War Table: rows of styled segments, exactly `w` cells wide. No Ink, so the mod can reuse it.
import stringWidth from "string-width";
import { GROK_UNTESTED, untested } from "./grokUntested.js";
import { STATES, WORD, needs, safeText, toAscii, type ArmyView, type Soldier, type Tone } from "./model.js";

export interface Seg { text: string; tone?: Tone; bold?: boolean }
export type Row = Seg[];

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold });
/** Terminal cells, the same measure Ink uses (wide CJK and emoji are two, combining marks none). */
export const cells = (s: string): number => stringWidth(s);
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** The longest grapheme prefix of s that is at most max cells wide. */
export function takeCells(s: string, max: number): string {
  let out = "", used = 0;
  for (const { segment } of segmenter.segment(s)) {
    const c = cells(segment);
    if (used + c > max) break;
    out += segment;
    used += c;
  }
  return out;
}
export const rowWidth = (r: Row): number => r.reduce((n, s) => n + cells(s.text), 0);
export const plain = (r: Row): string => r.map((s) => s.text).join("");

/** Clip to w cells with an ellipsis, then pad. */
export function fit(r: Row, w: number): Row {
  if (w <= 0) return [];
  const n = rowWidth(r);
  if (n <= w) return n < w ? [...r, seg(" ".repeat(w - n))] : r;
  const out: Row = [];
  let used = 0;
  for (const s of r) {
    const sw = cells(s.text);
    if (used + sw <= w - 1) { out.push(s); used += sw; continue; }
    const keep = takeCells(s.text, Math.max(0, w - 1 - used));
    out.push({ ...s, text: keep + "…" });
    used += cells(keep) + 1;
    break;
  }
  return used < w ? [...out, seg(" ".repeat(w - used))] : out;
}

/** Left and right parts, padded between so the row is w cells. When they do not fit, the left is clipped and the right stays whole. */
export function lr(l: Row, r: Row, w: number): Row {
  const rw = rowWidth(r);
  const gap = w - rowWidth(l) - rw;
  if (gap >= 1) return [...l, seg(" ".repeat(gap)), ...r];
  if (w - rw - 1 < 1) return fit(r, w);
  return [...fit(l, w - rw - 1), seg(" "), ...r];
}

const asciiRow = (r: Row, ascii: boolean): Row => (ascii ? r.map((s) => ({ ...s, text: toAscii(s.text) })) : r);
const kfmt = (k: number): string => `${k}k`;

/** A five-cell meter to the 200k handoff line. */
function cell5(tokensK: number): Row {
  const f = Math.min(1, tokensK / 200);
  const n = Math.round(f * 5);
  const tone: Tone = f >= 0.9 ? "dn" : f >= 0.5 ? "wn" : "ok";
  return [seg("▓".repeat(n), tone), seg("░".repeat(5 - n), "fa")];
}

export type StripMode = "full" | "tokens" | "names" | "tag";
const MODES: StripMode[] = ["full", "tokens", "names", "tag"];

function stripItem(s: Soldier, mode: StripMode): Row {
  const look = STATES[s.state];
  const word = WORD[s.state];
  const row: Row = [
    seg(look.glyph, look.tone, look.bold),
    seg(" "),
    seg(safeText(mode === "tag" ? s.tag : s.name), s.colour, true),
  ];
  if (word) row.push(seg(` ${word}`, look.tone, look.bold));
  if (untested(s.host)) row.push(seg(` ${GROK_UNTESTED}`, "wn"));
  if (mode === "full" && s.tokensK) row.push(seg(" "), ...cell5(s.tokensK), seg(` ${kfmt(s.tokensK)}`, "dm"));
  if (mode === "tokens" && s.tokensK) row.push(seg(` ${kfmt(s.tokensK)}`, "dm"));
  return row;
}

function stripAt(soldiers: Soldier[], mode: StripMode, ascii: boolean, marker: Row = [], prefix = true): Row {
  const row: Row = prefix ? [seg(" "), seg("army", "ac", true), seg("  ")] : [seg(" ")];
  soldiers.forEach((s, i) => {
    if (i) row.push(seg("  "));
    row.push(...asciiRow(stripItem(s, mode), ascii));
  });
  if (marker.length) row.push(...(soldiers.length ? [seg("  ")] : []), ...marker);
  return row;
}

/**
 * HOST-6: one line in roster order. It steps down full -> tokens -> names -> tag as the width shrinks;
 * only needs-you states carry a word. Past tags it folds: soldiers that need nothing first, as `+N more`,
 * then owner-attention overflow, as `+N · /decisions`. The right-hand segment is always kept.
 */
export function stripRow(view: ArmyView, right: Row = []): Row {
  const w = view.width, ascii = view.ascii;
  const rightRow = asciiRow(right, ascii);
  const room = w - rowWidth(rightRow) - 1;
  const done = (row: Row): Row => asciiRow(lr(row, rightRow, w), ascii);
  for (const mode of MODES) {
    const row = stripAt(view.soldiers, mode, ascii);
    if (rowWidth(row) <= room) return done(row);
  }
  const shown = [...view.soldiers];
  const folded: Soldier[] = [];
  // Every candidate keeps both counts whole: `+N more` and `+M · /decisions`. A shorter form of the same marker
  // is tried before folding one more soldier; the decorative "army" prefix goes only when no soldier is left.
  const markers = (): Row[] => {
    const owner = folded.filter((s) => needs(s.state)).length;
    const more = folded.length - owner;
    const m = (t: string, tone: Tone): Row => [seg(t, tone, true)];
    if (!owner) return [m(`+${more} more`, "dm")];
    const decisions = m(`+${owner} · /decisions`, "wn");
    if (!more) return [decisions];
    return [[...m(`+${more} more`, "dm"), seg("  "), ...decisions], [...m(`+${more}`, "dm"), seg(" "), ...m(`+${owner} /decisions`, "wn")]];
  };
  // Fold the last soldier that needs nothing; once only owner-attention soldiers remain, fold from the end.
  while (shown.length) {
    let at = -1;
    for (let i = shown.length - 1; i >= 0; i--) if (!needs(shown[i].state)) { at = i; break; }
    folded.unshift(...shown.splice(at < 0 ? shown.length - 1 : at, 1));
    for (const marker of markers()) {
      const row = stripAt(shown, "tag", ascii, marker);
      if (rowWidth(row) <= room) return done(row);
    }
  }
  const last = markers();
  for (const marker of last) {
    const row = stripAt([], "tag", ascii, marker);
    if (rowWidth(row) <= room) return done(row);
  }
  // Last resort: the leading space goes before the link would clip (`+1 +10 /decisions` beside a 26-cell segment at 44).
  const bare = stripAt([], "tag", ascii, last[last.length - 1], false);
  return done(rowWidth(bare) - 1 <= room ? bare.slice(1) : bare);
}

/** Cells for each field when they share `total`: one cell at a time to the fields still short, so none starves. */
function share(lens: number[], total: number): number[] {
  const out = lens.map(() => 0);
  let left = Math.max(total, 0);
  while (left > 0 && out.some((o, i) => o < lens[i])) {
    for (let i = 0; i < lens.length && left > 0; i++) if (out[i] < lens[i]) { out[i]++; left--; }
  }
  return out;
}
/** t cut to n cells with an ellipsis (n of 1 leaves just the ellipsis). */
const clipTo = (t: string, n: number): string => (cells(t) <= n ? t : n <= 1 ? "…" : takeCells(t, n - 1) + "…");

/**
 * HOST-4: from 50 columns one line, name · id · model · queue count with the state on the right;
 * below 50, two lines: name and state, then id, model and the queue count. The state and a whole queue count
 * (zero too) are reserved first; the name, id and model share what is left, each budgeted on its own.
 */
export function headerRows(s: Soldier, w: number, ascii = false): Row[] {
  const look = STATES[s.state];
  // The chosen profile is measured before padding: ASCII turns wide characters into one cell each.
  const prof = (t: string): string => (ascii ? toAscii(t) : t);
  const name = prof(safeText(s.name)), id = prof(safeText(s.id)), model = prof(safeText(s.model));
  const queue = `${s.queued} queued`;
  const state: Row = [seg(look.glyph, look.tone, look.bold), seg(" "), seg(`${look.word} `, look.tone, look.bold)];
  const done = (r: Row): Row => asciiRow(r, ascii);
  const sep = " · ";
  if (w >= 50) {
    // Leading space, three separators, the queue count, the state and one gap are fixed.
    const room = w - 1 - 3 * cells(sep) - cells(queue) - rowWidth(state) - 1;
    const [n, i, m] = share([cells(name), cells(id), cells(model)], room);
    const left: Row = [seg(" "), seg(clipTo(name, n), s.colour, true), seg(`${sep}${clipTo(id, i)}${sep}${clipTo(model, m)}${sep}${queue}`, "dm")];
    return [done(lr(left, state, w))];
  }
  const nameRoom = w - 1 - rowWidth(state) - 1;
  const [i, m] = share([cells(id), cells(model)], w - 1 - 2 * cells(sep) - cells(queue));
  const first: Row = [seg(" "), seg(clipTo(name, nameRoom), s.colour, true)];
  const second: Row = [seg(" "), seg(`${clipTo(id, i)}${sep}${clipTo(model, m)}${sep}${queue}`, "dm")];
  return [lr(first, state, w), fit(second, w)].map(done);
}
