// The war ledger as the finished table's drawer: what each soldier did this run. No Ink, so the mod can reuse it.
import { safeText, type ArmyView, type Tone } from "./model.js";
import { drawerBox, finishedRows, rw, shown, wrapRow } from "./summaryRows.js";
import { fit, type Row, type Seg } from "./layout.js";
import type { TableScene } from "./tableRows.js";
import { GROK_UNTESTED, untested } from "./grokUntested.js";

export interface LedgerLine {
  soldier: string; briefs: number; answers: number; peakK: number; time: string;
  /** What happened to that context: the soldier handed off, or the session began cold. */
  peakMark?: "handoff" | "cold";
  /** Left out when the soldier's CLI reported no cost; never an estimate. */
  costUsd?: number;
  outcome: { mark: "✓" | "⇥" | "!"; text: string };
}

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold });
const MARK = { handoff: seg("⇥", "wn"), cold: seg("❄", "in") };

/** The name, briefs, answers, peak context, time and cost columns; the outcome follows them. */
function columns(name: Seg, briefs: string, answers: string, peak: Row, time: string, cost: string, outcome: Row): Row {
  const peakWidth = peak.reduce((n, s) => n + s.text.length, 0);
  return [
    { ...name, text: name.text.padEnd(9) }, seg(briefs.padStart(6)), seg(answers.padStart(8)), seg("  "),
    ...peak, seg(" ".repeat(Math.max(1, 9 - peakWidth))), seg(time.padStart(6)), seg(cost.padStart(8)), seg("   "), ...outcome,
  ];
}

/** A narrow screen's soldier: name, time, cost, counts and peak, with the outcome wrapped under it. */
function block(name: Seg, l: LedgerLine, peak: Row, cost: string, outcome: Row, inner: number, flag: string): Row[] {
  // A grok soldier's whole label sits beside its name, before the fields and the outcome are laid out; the fields give up their padding for it.
  const tag: Row = flag ? [seg(" "), seg(flag, "wn")] : [];
  const fields: Row = flag ? [seg(" "), seg(l.time), seg(" "), seg(cost), seg("  "), seg(`${l.briefs}/${l.answers}`), seg(" "), ...peak]
    : [seg(l.time.padStart(6)), seg(cost.padStart(8)), seg("  "), seg(`${l.briefs}/${l.answers}`), seg(" "), ...peak];
  const lead: Row = [flag ? name : { ...name, text: name.text.padEnd(9) }, ...tag, ...fields];
  // A name too long for its line goes on its own line (the label with it), the fields under it.
  const top: Row[] = rw(lead) <= inner ? [lead] : [...wrapRow([name, ...tag], inner), [seg("  "), ...fields]];
  return [...top, ...wrapRow(outcome, inner - 2).map((r): Row => [seg("  "), ...r])];
}

export function ledgerRows(view: ArmyView, scene: TableScene, lines: LedgerLine[], height: number): Row[] {
  const inner = view.width - 4;
  const head = columns(seg("soldier"), "briefs", "answers", [seg("peak ctx")], "time", "cost", [seg("outcome")]);
  const parts = lines.map((l) => {
    const s = view.soldiers.find((x) => x.id === l.soldier);
    const peak = [seg(`${l.peakK}k`), ...(l.peakMark ? [seg(" "), MARK[l.peakMark]] : [])];
    const cost = Number.isFinite(l.costUsd) ? `$${l.costUsd!.toFixed(2)}` : "—";
    const t = (text: string) => shown(view, safeText(text));
    const name = seg(t(s?.name ?? l.soldier), s?.colour, true);
    const flag = untested(s?.host);
    const outcome: Row = [seg(l.outcome.mark, l.outcome.mark === "✓" ? "ok" : "wn"), seg(` ${t(l.outcome.text)}`)];
    // The table row ends in the label; a reflowed block carries it beside the name instead.
    const wideOutcome: Row = [...outcome, ...(flag ? [seg(`  ${flag}`, "wn")] : [])];
    return { row: columns(name, String(l.briefs), String(l.answers), peak, t(l.time), cost, wideOutcome), block: block(name, { ...l, time: t(l.time) }, peak, cost, outcome, inner, flag) };
  });
  // The switch hint is kept: the descriptive text gives up cells before it does.
  const hint = seg("  t summary", "fa");
  const lead: Row = [seg("✓", "ok"), seg(" war ledger", "ac", true), seg("  what each soldier did this run", "dm")];
  const title: Row = [...(rw(lead) + rw([hint]) <= view.width - 5 ? lead : fit(lead, Math.max(1, view.width - 5 - rw([hint])))), hint];
  // Too narrow for the columns: each soldier reflows onto lines instead of being clipped.
  const wide = [head, ...parts.map((p) => p.row)].every((r) => rw(r) <= inner);
  const narrow: Row = [seg("soldier".padEnd(9)), seg("time".padStart(6)), seg("cost".padStart(8)), seg("  "), seg("b/a peak")];
  const dim = (r: Row): Row => r.map((s) => ({ ...s, tone: "dm" as Tone }));
  const table: Row[] = wide ? [dim(head), ...parts.map((p) => p.row)] : [dim(narrow), ...parts.flatMap((p) => p.block)];
  return finishedRows(view, scene, height, (room) => drawerBox(view, title, table, Math.min(room, table.length + 2)));
}
