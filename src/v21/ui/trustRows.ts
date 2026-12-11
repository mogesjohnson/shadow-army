// The trust card (ARM-7) as rows: what the office asks before it starts anything, drawn in place of an empty army.
// Pure, like the other *Rows files. The rows hold text from the folder's files: every control character shows escaped.
import type { TrustRow } from "../../v2/cli.js";
import { policyRowLines, SOLDIER_POLICY } from "../../v2/trustRows.js";
import { escaped, TRUST_ANSWER, TRUST_QUESTION } from "../../v2/cli.js";
import { cells, fit, takeCells, type Row } from "./layout.js";
import { GROK_UNTESTED, untested } from "./grokUntested.js";

export interface TrustScene {
  rows: TrustRow[];
  /** What the owner has typed so far. */
  typed: string;
  /** The last words: the key hint, or why the last answer accepted nothing. */
  hint: string;
}
export const TRUST_TITLE = "waiting for trust";
export const TRUST_HINT = `type "${TRUST_ANSWER}" then enter · esc clears · q or ctrl+c quits and accepts nothing`;

/** A soldier's row: the name and, for grok, the whole label right after it (the name gives way for it); the model and the rest come after. */
function soldierLine(r: Extract<TrustRow, { kind: "soldier" }>, width: number): string {
  const label = untested(r.cli);
  let name = escaped(r.name);
  // The row is indented 3 and may end in an ellipsis that takes the last cell: the label must end a cell before the width.
  const room = width - 3 - 3 - cells(GROK_UNTESTED) - 1;
  if (label && cells(name) > room) name = `${takeCells(name, Math.max(0, room - 1))}…`;
  return [name, label, ...[label ? "" : r.cli, r.model, r.autonomy].filter(Boolean).map(escaped)].filter(Boolean).join(" · ");
}

const rowLines = (r: TrustRow, width: number): string[] =>
  r.kind === "file" && r.name === SOLDIER_POLICY ? policyRowLines(r, escaped) : [r.kind === "file" ? `${r.state.padEnd(7)} ${escaped(r.name)}${r.soldier ? ` (${escaped(r.soldier)})` : ""}  ${r.hash.slice(0, 12)}`
  : r.kind === "soldier" ? soldierLine(r, width)
  : `${escaped(r.file)} server ${escaped(r.name)}: ${escaped(r.target)}`];

/** `width` by `height` cells: a line is clipped with an ellipsis, never wrapped, and the question and the typed line stay in view. */
export function trustRows(width: number, scene: TrustScene, height: number): Row[] {
  const head: Row[] = [
    [{ text: " ! ", tone: "wn", bold: true }, { text: TRUST_TITLE, tone: "wn", bold: true }, { text: "  nothing is started until you answer", tone: "dm" }],
    [{ text: " The army waits for you to trust this folder's Shadow Army files.", tone: "dm" }],
    [],
  ];
  const tail: Row[] = [
    [],
    [{ text: ` ${escaped(TRUST_QUESTION)}`, bold: true }],
    [{ text: "   Not now: send nothing; the army keeps waiting", tone: "dm" }],
    [{ text: `   ${TRUST_ANSWER}: type it exactly, then enter`, tone: "dm" }],
    [{ text: ` > ${escaped(scene.typed)}▌`, tone: "tx", bold: true }],
    [{ text: ` ${scene.hint}`, tone: "dm" }],
  ];
  // The rows give way before the question does: the last rows that fit, with a count of what is left out.
  const room = Math.max(0, height - head.length - tail.length);
  const lines = scene.rows.flatMap((r) => rowLines(r, width));
  const shown = lines.length > room ? lines.slice(0, Math.max(0, room - 1)) : lines;
  const body: Row[] = shown.map((l) => [{ text: `   ${l}` }]);
  if (shown.length < lines.length) body.push([{ text: `   … ${lines.length - shown.length} more`, tone: "dm" }]);
  const all = [...head, ...body.slice(0, room), ...tail];
  while (all.length < height) all.splice(all.length - tail.length, 0, []);
  return all.slice(0, Math.max(height, tail.length)).map((r) => fit(r, width));
}
