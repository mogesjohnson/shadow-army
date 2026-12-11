// Wherever a grok soldier is named, `grok: untested` shows whole, on one line (Codex review 279 C1).
import { describe, expect, it } from "vitest";
import { FINISHED_SCENE, LEDGER, LEDGER_SCENE, NEEDS_SCENE, ROSTER, SUMMARY, WORK_SCENE, finishedTable, needsSoldiers, warTable } from "./fixture.js";
import { ledgerRows } from "./ledgerRows.js";
import { summaryRows } from "./summaryRows.js";
import { cardRows } from "./cardRows.js";
import { GROK_UNTESTED } from "./grokUntested.js";
import { plain, stripRow } from "./layout.js";
import { tableRows } from "./tableRows.js";
import type { Row } from "./layout.js";

const lines = (rows: Row[]) => rows.map((r) => plain(r).trimEnd());
const count = (rows: string[]) => rows.filter((l) => l.includes(GROK_UNTESTED)).length;
const beru = ROSTER.find((s) => s.id === "beru")!;
const iron = ROSTER.find((s) => s.id === "iron")!;

describe("the card", () => {
  it.each([35, 31, 24])("carries the whole label at %i columns, and only for grok", (w) => {
    expect(count(lines(cardRows(beru, { role: "build", windowPct: 28, tool: "lint" }, { width: w })))).toBe(1);
    expect(count(lines(cardRows({ ...beru, state: "wait" }, { role: "build", note: { text: "1-3 answer" } }, { width: w })))).toBe(1);
    expect(count(lines(cardRows(iron, { role: "build" }, { width: w })))).toBe(0);
  });
  it("is still seven rows with the label", () => {
    expect(cardRows(beru, { role: "build", windowPct: 28, tool: "lint" }, { width: 35 })).toHaveLength(7);
  });
});

describe.each([[110, 28], [44, 24], [44, 18]])("the war table at %ix%i", (w, h) => {
  it("names the label on the folded row, the strip, the focus line and the decision, whole", () => {
    const all = lines(tableRows(warTable(w, false, ROSTER), WORK_SCENE, h));
    const pinned = lines(tableRows(warTable(w, false, needsSoldiers), NEEDS_SCENE, h));
    expect(all.at(-1)).toContain(GROK_UNTESTED);
    expect(all.some((l) => l.includes("Beru") && l.includes(GROK_UNTESTED) && l.includes("NEEDS YOU"))).toBe(true);
    expect(pinned.some((l) => l.includes("Beru") && l.includes(GROK_UNTESTED) && /[┃┏]/.test(l))).toBe(true);
    expect(pinned).toContain(pinned.find((l) => l.includes("1 Allow once")));
  });
});

it("keeps the label in the strip at every width where Beru is named", () => {
  for (const w of [44, 60, 80, 110]) {
    const row = plain(stripRow(warTable(w, false, ROSTER)));
    if (row.includes("Beru") || /\bBe\b/.test(row)) expect(row).toContain(GROK_UNTESTED);
  }
});

it("never splits the label when a wrapped summary or ledger row is long", () => {
  for (const line of ["wrote 3 files, 0 tests", "x".repeat(27)]) {
    const rows = lines(summaryRows(finishedTable(44), FINISHED_SCENE, { ...SUMMARY, worktrees: [{ soldier: "beru", line }] }, 31)).filter((l) => l.startsWith("│"));
    expect(rows.filter((l) => l.includes(GROK_UNTESTED))).toHaveLength(1);
    expect(rows.join("")).not.toMatch(/grok:\s*│\s*│\s*untested/);
  }
  const long = finishedTable(44);
  const view = { ...long, soldiers: long.soldiers.map((s) => (s.id === "beru" ? { ...s, name: "B".repeat(30) } : s)) };
  const rows = lines(ledgerRows(view, LEDGER_SCENE, LEDGER, 31)).filter((l) => l.startsWith("│"));
  expect(rows.filter((l) => l.includes(GROK_UNTESTED))).toHaveLength(1);
});

it("counts a second waiting soldier instead of cutting the label, on the focus line and the panel", () => {
  const army = needsSoldiers.map((s) => (s.id === "iron" ? { ...s, state: "wait" as const } : s));
  for (const w of [44, 80]) {
    const rows = lines(tableRows(warTable(w, false, army), { ...NEEDS_SCENE, pinned: undefined }, 24));
    for (const l of rows.filter((x) => x.includes("Beru") && /^( focus|║ ! waiting)/.test(x))) expect(l, l).toContain(GROK_UNTESTED);
  }
});
