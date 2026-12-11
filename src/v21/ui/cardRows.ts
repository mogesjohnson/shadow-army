// The War Table soldier card: seven rows, exactly `width` cells wide. No Ink, so the mod can reuse it.
import { STATES, needs, safeText, toAscii, type Soldier, type SoldierState, type Tone } from "./model.js";
import { cells, fit, lr, rowWidth, takeCells, type Row, type Seg } from "./layout.js";

import { GROK_UNTESTED, untested } from "./grokUntested.js";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** What a card shows beyond the view model's soldier. */
export interface CardInfo {
  role: string;
  elapsed?: string;
  /** The card's task line, when it is worded differently from the strip's. */
  task?: string;
  /** The tool running now. It takes the third line, before `note`. */
  tool?: string;
  note?: Seg;
  windowPct?: number;
}
export interface CardOpts { width: number; focus?: boolean; notch?: "top" | "bottom"; ascii?: boolean }
export type Edge = "round" | "heavy" | "dashed";

const DASHED: ReadonlySet<SoldierState> = new Set(["start", "idle", "cold", "off"]);
/** The border tells states apart without colour: heavy needs the owner, dashed is not in a turn. */
export const cardEdge = (s: SoldierState): Edge => (needs(s) ? "heavy" : DASHED.has(s) ? "dashed" : "round");

/** Top-left, top-right, bottom-left, bottom-right, horizontal, vertical. */
const BOX: Record<Edge, string[]> = {
  round: ["╭", "╮", "╰", "╯", "─", "│"],
  heavy: ["┏", "┓", "┗", "┛", "━", "┃"],
  dashed: ["╭", "╮", "╰", "╯", "┄", "┆"],
};
// The card glyphs the slice's ASCII table lacks; toAscii does the rest.
const CARD_ASCII: Record<string, string> = {
  "╭": "+", "╮": "+", "╰": "+", "╯": "+", "┏": "+", "┓": "+", "┗": "+", "┛": "+", "┬": "+", "┴": "+",
  "━": "=", "┃": "|", "┄": ".", "┆": ":", "▶": ">", "✓": "v", "−": "-",
};
const ascii = (text: string): string => toAscii(Array.from(text, (c) => CARD_ASCII[c] ?? c).join(""));
/** Under 40 columns the role leaves the title and leads the task line (the "needs 110" frame). */
const NARROW = 40;
const MIN_WIDTH = 12;

type Mk = (text: string, tone?: Tone, bold?: boolean) => Seg;

function stateRow(s: Soldier, elapsed: string | undefined, inner: number, seg: Mk): Row {
  const look = STATES[s.state];
  const left = [seg(`${look.glyph} ${look.word}`, look.tone, look.bold)];
  if (elapsed) left.push(seg(`  ${safeText(elapsed)}`, "dm"));
  // A grok soldier's state line ends in the whole label in place of its host name; a line too short for it is drawn the usual way.
  const label = untested(s.host) ? seg(GROK_UNTESTED, "wn") : undefined;
  if (label && rowWidth(left) + 1 + rowWidth([label]) <= inner) return lr(left, [label], inner);
  if (label && elapsed && rowWidth([left[0]]) + 1 + rowWidth([label]) <= inner) return lr([left[0]], [label], inner);
  const room = inner - rowWidth(left) - 1;
  const host = seg(safeText(s.host), "dm");
  // The host is cut to the room left; under four cells it would say nothing, so it is dropped.
  if (rowWidth([host]) <= room) return lr(left, [host], inner);
  return room >= 4 ? lr(left, fit([host], room), inner) : left;
}

/** Ten cells to the 200k handoff line. */
function meterRow(tokensK: number, seg: Mk): Row {
  if (!tokensK) return [];
  const f = Math.min(1, tokensK / 200);
  const n = Math.round(f * 10);
  const tone: Tone = f >= 0.9 ? "dn" : f >= 0.5 ? "wn" : "ok";
  return [seg("▓".repeat(n), tone), seg("░".repeat(10 - n), "fa"), seg(` ${tokensK}k/200k handoff`, "dm")];
}

/** Replace the cell at `col`, where a stem to the Monarch leaves the border. A wide grapheme there is blanked to its other cell; the rest of the row stays. */
function stamp(row: Row, col: number, ch: string): Row {
  const out: Row = [];
  let at = 0;
  for (const s of row) {
    let text = "";
    for (const { segment } of segmenter.segment(s.text)) {
      const c = cells(segment);
      text += c > 0 && at <= col && col < at + c ? " ".repeat(col - at) + ch + " ".repeat(at + c - col - 1) : segment;
      at += c;
    }
    out.push({ ...s, text });
  }
  return out;
}

/** Word-wrap text to `width` cells; a word longer than a line is cut by grapheme. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (let word of text.split(" ")) {
    if (!line && !word) continue;
    while (cells(word) > width) {
      if (line) { lines.push(line); line = ""; }
      const head = takeCells(word, width) || Array.from(word)[0];
      lines.push(head);
      word = word.slice(head.length);
    }
    if (line && cells(line) + 1 + cells(word) > width) { lines.push(line); line = ""; }
    line = line ? `${line} ${word}` : word;
  }
  return line ? [...lines, line] : lines;
}
const wrapped = (text: string, width: number, tone: Tone, mk: Mk, bold?: boolean): Row[] =>
  wrap(text, width).map((t) => [mk(t, tone, bold)]);

export function cardRows(s: Soldier, info: CardInfo, opts: CardOpts): Row[] {
  const w = Math.max(MIN_WIDTH, opts.width);
  // The ASCII profile is applied to each text before it is measured, so wrapping, fitting and padding see its widths.
  const seg: Mk = (text, tone, bold) => ({ text: opts.ascii ? ascii(text) : text, tone, bold });
  const inner = w - 4;
  const narrow = w < NARROW;
  const edge = cardEdge(s.state);
  const tone: Tone = edge === "heavy" ? "wn" : s.state === "cold" ? "in" : edge === "dashed" ? "fa" : s.state === "near" ? "wn" : "ac";
  const [tl, tr, bl, br, h, v] = BOX[edge];

  const name = safeText(s.name), role = safeText(info.role);
  const title: Row = [seg(opts.focus ? ` ▶ ${name} ` : name, s.colour, true)];
  if (!narrow) title.push(seg(` · ${role}`, "dm"));
  const label: Row = [seg(" "), ...(rowWidth(title) > w - 5 ? fit(title, w - 5) : title), seg(" ")];
  const top: Row = [seg(tl + h, tone), ...label, seg(h.repeat(w - 3 - rowWidth(label)) + tr, tone)];
  const bottom: Row = [seg(bl + h.repeat(w - 2) + br, tone)];

  const task = seg(safeText(info.task ?? s.task), "tx");
  const third: Row = info.tool
    ? [seg("↳", "in"), seg(` ${safeText(info.tool)}`, "dm")]
    : info.note ? [{ ...seg(safeText(info.note.text)), tone: info.note.tone, bold: info.note.bold }] : [];
  const meter = meterRow(s.tokensK, seg);
  const win: Row = info.windowPct === undefined ? [] : [seg(`${" ".repeat(11)}· ${info.windowPct}% window`, "dm")];
  // A card that needs the owner keeps its whole question and keys in view (VIS-3): they wrap and the card grows.
  // A card carrying an answer prompt takes this layout even with a tool label, which then comes after the keys.
  const decision = needs(s.state) && (!info.tool || !!info.note);
  let body: Row[];
  if (decision) {
    const q = safeText(info.task ?? s.task);
    const lines = [
      ...wrapped(narrow ? `${role} · ${q}` : q, inner, "tx", seg),
      ...(info.note ? wrapped(safeText(info.note.text), inner, info.note.tone ?? "wn", seg, info.note.bold) : []),
    ];
    const tail = [info.tool ? third : [], meter, win].filter((r) => r.length);
    body = [stateRow(s, info.elapsed, inner, seg), ...lines, ...tail];
    while (body.length < 5) body.push([]);
  } else {
    body = [stateRow(s, info.elapsed, inner, seg), narrow ? [seg(`${role} · `, "dm"), task] : [task], third, meter, win];
  }

  // A card whose state line had no room for the label carries it on a row of its own: the last empty row below, else the context line's.
  if (untested(s.host) && !body[0].some((x) => x.text === GROK_UNTESTED)) {
    const at = [4, 2, 3].find((i) => i < body.length && !body[i].length);
    const label = [seg(GROK_UNTESTED, "wn")];
    if (at !== undefined) body[at] = label;
    else if (decision) body.push(label);
    else body[4] = label;
  }

  const col = Math.floor((w - 1) / 2);
  const ascii_ = !!opts.ascii;
  const rows: Row[] = [
    opts.notch === "top" ? stamp(top, col, ascii_ ? "+" : "┴") : top,
    ...body.map((r) => [seg(v, tone), seg(" "), ...fit(r, inner), seg(" "), seg(v, tone)]),
    opts.notch === "bottom" ? stamp(bottom, col, ascii_ ? "+" : "┬") : bottom,
  ];
  // fit adds its ellipsis after the profile was applied; the ASCII stand-in is one cell too.
  return opts.ascii ? rows.map((r) => r.map((x) => ({ ...x, text: x.text.replaceAll("…", "~") }))) : rows;
}
