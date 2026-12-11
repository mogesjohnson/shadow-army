// The finished War Table and its summary drawer as rows. No Ink, so the mod can reuse them.
import { safeText, toAscii, type ArmyView, type Message, type Soldier, type Tone } from "./model.js";
import { cardRows, type CardInfo } from "./cardRows.js";
import { monarchRows } from "./boardRows.js";
import { cells, fit, lr, rowWidth, type Row, type Seg } from "./layout.js";
import { tableRows, type TableScene } from "./tableRows.js";
import { GROK_UNTESTED, untested } from "./grokUntested.js";

/** What the last answer said, and what each worktree holds. */
export interface Summary {
  from: string; report: string; answered: string; changes: string; tests: string; applied: string;
  worktrees: { soldier: string; line: string }[];
}

// tableRows' own threshold: under it the board folds to the tree.
const BOARD_WIDTH = 110, BOARD_HEIGHT = 28, SEATS = 6, BOARD_DRAWER_AT = 23;

// Widths and clipping are layout.ts's (string-width cells); only the grapheme split for breaking a long word lives here.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const parts = (text: string): string[] => Array.from(graphemes.segment(text), (x) => x.segment);
export const rw = rowWidth;
/** Words of a row wrapped to `w` columns, tones kept; a word wider than a line is broken between characters. */
export function wrapRow(row: Row, w: number): Row[] {
  const lines: Row[] = [[]];
  let used = 0;
  const put = (text: string, x: Seg, width: number) => { lines[lines.length - 1].push({ ...x, text }); used += width; };
  const next = () => { lines.push([]); used = 0; };
  for (const x of row) {
    // The grok label is one word for wrapping: it is never split between lines.
    for (const token of x.text.split(new RegExp(`(${GROK_UNTESTED}|\\s+)`)).filter(Boolean)) {
      const width = cells(token);
      if (/^\s+$/.test(token)) { if (used && used + width <= w) put(token, x, width); continue; }
      if (used && used + width > w) next();
      if (width <= w) { put(token, x, width); continue; }
      for (const g of parts(token)) {
        if (used && used + cells(g) > w) next();
        put(g, x, cells(g));
      }
    }
  }
  return lines.filter((l) => l.length);
}

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold });
// The glyphs of these screens that toAscii's table lacks.
const MORE_ASCII: Record<string, string> = {
  "╭": "+", "╮": "+", "╰": "+", "╯": "+", "╔": "+", "╗": "+", "╚": "+", "╝": "+", "═": "=", "║": "|", "✓": "v", "−": "-", "—": "-", "◂": "<", "▸": ">", "■": "#", "□": "=", "◆": "*",
};
export const own = (rows: Row[], ascii: boolean): Row[] =>
  !ascii ? rows : rows.map((r) => r.map((s) => ({ ...s, text: toAscii(Array.from(s.text, (c) => MORE_ASCII[c] ?? c).join("")) })));
/** Text as the screen will show it: in the ASCII profile each character is already its replacement, so wrapping measures what is drawn. */
export const shown = (view: ArmyView, text: string): string => (view.ascii ? own([[{ text }]], true)[0][0].text : text);

/** A drawer box of at most `height` rows, borders included; a short screen drops its last lines. */
export function drawerBox(view: ArmyView, title: Row, body: Row[], height: number): Row[] {
  if (height < 3) return [];
  const w = view.width, side = seg("│", "ok");
  const label: Row = [seg(" "), ...fit(title, Math.min(rw(title), w - 5)), seg(" ")];
  return own([
    [seg("╭─", "ok"), ...label, seg("─".repeat(w - 3 - rw(label)) + "╮", "ok")],
    ...(body.length > height - 2 && height > 3
      ? [...body.slice(0, height - 3), [seg(`… ${body.length - (height - 3)} more rows`, "dm")]]
      : body.slice(0, height - 2)
    ).map((r) => [side, seg(" "), ...fit(r, w - 4), seg(" "), side]),
    [seg("╰" + "─".repeat(w - 2) + "╯", "ok")],
  ], view.ascii);
}

/** An idle soldier keeps a solid border once nothing needs the owner: a working card's frame with its own state line. */
function card(s: Soldier, info: CardInfo, opts: Parameters<typeof cardRows>[2]): Row[] {
  const own = cardRows(s, info, opts);
  if (s.state !== "idle") return own;
  const solid = cardRows({ ...s, state: "work" }, info, opts);
  solid[1] = [...solid[1].slice(0, 2), ...own[1].slice(2, -2), ...solid[1].slice(-2)];
  return solid;
}

const money = (usd: number | undefined): string | undefined => (Number.isFinite(usd) ? `$${usd!.toFixed(2)}` : undefined);

/** What a screen puts around the board: its two top lines, and the Monarch panel's three inner lines. */
export interface Chrome {
  top: [Row, Row];
  /** The message the panel's box is drawn from; its talk line is the box's fourth row. */
  talk?: Message;
  /** `box` is monarchRows' panel; `edged` puts the box's sides around a line `view.width - 4` wide. */
  panel: (box: Row[], edged: (line: Row) => Row) => Row[];
  /** A line in place of a started soldier's context meter. */
  meter?: Row;
  /** The tree's note for a started soldier whose measurement is missing, built into its row; the gauge is dropped, and an unstarted soldier gets none. */
  unknown?: string;
}

/** The War Table around a drawer: `drawer` gets the rows left under the board or the tree. */
export function drawnRows(view: ArmyView, scene: TableScene, height: number, chrome: Chrome, drawer: (left: number) => Row[]): Row[] {
  const w = view.width;
  // A peer line makes the War Table's panel five rows; the panel and the drawer are replaced below.
  const talk: Message = { time: "", from: "monarch", to: "monarch", kind: "peer", text: "", status: "delivered" };
  // The drawer keeps all its rows: when the board would leave it fewer, the tree stands in and the board gives up its rows first.
  const need = drawer(Infinity).length;
  const board = w >= BOARD_WIDTH && height >= BOARD_HEIGHT && view.soldiers.length <= SEATS && height - 1 - BOARD_DRAWER_AT >= need;
  // The tree folds first when it would leave the drawer fewer rows than it needs: the last soldiers collapse into one count.
  const shownCount = board ? view.soldiers.length : Math.max(1, Math.min(view.soldiers.length, height - 5 - need));
  const folded = view.soldiers.length - shownCount;
  const treeView = folded ? { ...view, soldiers: view.soldiers.slice(0, shownCount) } : view;
  const base = tableRows(treeView, { ...scene, messages: [talk], unknown: chrome.unknown }, board ? height : Math.min(height, BOARD_HEIGHT - 1));
  const rows = [...base.slice(0, -1), ...Array.from({ length: height - base.length }, () => fit([], w)), base[base.length - 1]];
  const put = (at: number, next: Row[]) => next.forEach((r, i) => { if (at + i < height - 1) rows[at + i] = fit(r, w); });
  put(0, own(chrome.top, view.ascii));

  // The tree is one row per soldier, so its drawer starts four rows below their count.
  let at = shownCount + 4;
  if (folded) put(shownCount + 3, own([[seg(` +${folded} more soldiers`, "dm")]], view.ascii));
  if (board) {
    const cw = Math.floor((w - 4) / 3), gap = seg(" ".repeat(Math.floor((w - 3 * cw) / 4)));
    const cards = (from: number, notch: "top" | "bottom"): Row[] => {
      const three = [0, 1, 2].map((i) => {
        const s = view.soldiers[from + i];
        if (!s) return undefined;
        const info = scene.cards[s.id] ?? { role: "" };
        const drawn = card(s, info, { width: cw, focus: scene.focus === s.id, notch, ascii: view.ascii });
        // The meter is the card's fifth row; its sides stay.
        if (chrome.meter && s.state !== "off") {
          drawn[4] = [...drawn[4].slice(0, 2), ...own([fit(chrome.meter, cw - 4)], view.ascii)[0], ...drawn[4].slice(-2)];
        }
        return drawn;
      });
      return Array.from({ length: 7 }, (_, y) => three.flatMap((c) => [gap, ...(c?.[y] ?? [seg(" ".repeat(cw))])]));
    };
    put(2, cards(0, "bottom"));
    put(16, cards(3, "top"));
    const box = monarchRows(view, scene.briefs, chrome.talk ? [chrome.talk] : []);
    const edge = own([[seg("║", "ac")]], view.ascii)[0];
    const edged = (r: Row): Row => [...edge, seg(" "), ...own([fit(r, w - 4)], view.ascii)[0], seg(" "), ...edge];
    put(10, [box[0], ...chrome.panel(box, edged), box[box.length - 1]]);
    at = BOARD_DRAWER_AT;
  }
  const room = Math.max(0, height - 1 - at);
  const drawn = drawer(room);
  put(at, Array.from({ length: room }, (_, i) => drawn[i] ?? []));
  // A row cut above ends in an ellipsis, which the ASCII profile swaps too.
  return own(rows, view.ascii);
}

/** The finished screen: the run is over, and its panel says so. */
export function finishedRows(view: ArmyView, scene: TableScene, height: number, drawer: (left: number) => Row[]): Row[] {
  const w = view.width;
  const name: Row = [seg(" SHADOW ARMY ", "ac", true), seg(" war table", undefined, true)];
  const run = seg(`  run ${safeText(scene.runId)} · finished`, "dm");
  const idle: Row = [seg("0 working", "dm")];
  const left = rowWidth([...name, run, ...idle]) < w ? [...name, run] : name;
  const focus: Row = [seg(" focus: pane ", "ac", true), seg(" "), seg("nothing needs you", "dm"), seg(`   ${safeText(scene.hint)}`, "dm")];
  const cost = money(scene.briefs.costUsd);
  return drawnRows(view, scene, height, {
    top: [lr(left, idle, w), focus],
    talk: { time: "", from: "monarch", to: "monarch", kind: "peer", text: "", status: "delivered" },
    panel: (box, edged) => [
      box[1],
      edged(lr([seg("✓ nothing in flight", "ok")], cost ? [seg(`${cost} where the CLIs report a cost`, "dm")] : [], w - 4)),
      edged([seg("talk", "dm"), seg("  nothing in flight", "fa")]),
    ],
  }, drawer);
}

export function summaryRows(view: ArmyView, scene: TableScene, sum: Summary, height: number): Row[] {
  const soldier = (id: string) => view.soldiers.find((s) => s.id === id);
  // Every value is converted to the output profile before it is measured, wrapped or padded.
  const t = (text: string) => shown(view, safeText(text));
  const who = (id: string) => t(soldier(id)?.name ?? id);
  const spent = [scene.briefs.sinceFirst && t(scene.briefs.sinceFirst), money(scene.briefs.costUsd)].filter(Boolean).join(" · ");
  const inner = view.width - 4;
  // A label keeps its value: a long value wraps under its own label, a narrow row splits into one field per line.
  const field = (key: string, value: string): Row[] =>
    wrapRow([seg(t(value).trim() || "—")], Math.max(1, inner - 10)).map((r, i) => [seg(i ? " ".repeat(10) : key.padEnd(10), "dm"), ...r]);
  const flow = (row: Row): Row[] => (rw(row) <= inner ? [row] : wrapRow(row, inner));
  const changes = field("changes", sum.changes), tests = field("tests", sum.tests), applied = field("applied", sum.applied);
  const one: Row = [...changes[0], seg("        "), seg("tests  ", "dm"), seg(t(sum.tests).trim() || "—"), seg("        "), seg("applied  ", "dm"), seg(t(sum.applied).trim() || "—")];
  const facts = changes.length + tests.length + applied.length === 3 && rw(one) <= inner ? [one] : [...changes, ...tests, ...applied];
  // The switch hint is kept: the soldier and the report path give up cells before it does.
  const hint = seg("  t ledger", "fa");
  // A grok author's label stays whole beside the name: the report path gives way first, then the words "summary from".
  const flag: Row = untested(soldier(sum.from)?.host) ? [seg(` ${GROK_UNTESTED}`, "wn")] : [];
  const report = seg(` · ${t(sum.report)}`, "dm");
  const room = view.width - 5 - rw([hint]);
  const forms: Row[] = [[seg("✓", "ok"), seg(` summary from ${who(sum.from)}`, "ac", true), ...flag, report], [seg("✓", "ok"), seg(` summary from ${who(sum.from)}`, "ac", true), ...flag], [seg("✓", "ok"), seg(` ${who(sum.from)}`, "ac", true), ...flag]];
  const lead: Row = (flag.length ? forms.find((f) => rw(f) <= room) : rw(forms[0]) <= room ? forms[0] : undefined) ?? (flag.length ? [seg("✓", "ok"), ...fit([seg(` ${who(sum.from)}`, "ac", true)], Math.max(1, room - 1 - rw(flag))), ...flag] : fit(forms[0], Math.max(1, room)));
  const title: Row = [...lead, hint];
  return finishedRows(view, scene, height, (room) => drawerBox(view, title, [
    ...field("answered", sum.answered),
    ...facts,
    ...sum.worktrees.flatMap((tw) => flow([seg(who(tw.soldier), soldier(tw.soldier)?.colour), seg(`  ${t(tw.line)}`, "dm"), ...(untested(soldier(tw.soldier)?.host) ? [seg(`  ${GROK_UNTESTED}`, "wn")] : [])])),
    ...flow([seg("✓ The shadows return.", "ok", true), seg(spent && `  ${spent}${money(scene.briefs.costUsd) ? " where the CLIs report a cost" : ""}`, "dm")]),
    ...flow([seg("nothing is running · /send <soldier> <message> to type to one", "dm")]),
  ], room));
}
