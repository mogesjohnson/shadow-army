import React from "react";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { renderToString } from "ink";
import { ROSTER, warTable } from "./fixture.js";
import stringWidth from "string-width";
import { headerRows, plain, rowWidth, stripRow } from "./layout.js";
import { safeText } from "./model.js";
import { PaneHeader } from "./PaneHeader.js";
import { Strip } from "./Strip.js";

// Ink's own renderToString (ink-testing-library is not in the lockfile).
const ink = (node: React.ReactElement, columns: number): string[] =>
  stripVTControlCharacters(renderToString(node, { columns })).split("\n").map((l) => l.trimEnd());
const strip = (w: number, ascii = false, soldiers = ROSTER) => ink(<Strip view={warTable(w, ascii, soldiers)} />, w);
const header = (id: string, w: number, ascii = false) =>
  ink(<PaneHeader soldier={ROSTER.find((s) => s.id === id)!} width={w} ascii={ascii} />, w);

describe("v2.1 strip (HOST-6)", () => {
  it("matches the canvas's 110-column army row (d5.txt, tokens step)", () => {
    expect(strip(110)).toEqual([" army  ◐ Iron 112k  ⚠ Igris 181k  ! Beru waiting grok: untested 64k  ○ Tusk 38k  ❄ Kaisel 142k  · Bellion"]);
  });

  it("matches the canvas's 80x24 army row (d5.txt, names step)", () => {
    expect(strip(80)).toEqual([" army  ◐ Ir  ⚠ Ig  ! Be waiting grok: untested  ○ Tu  ❄ Ka  · Bl"]);
  });

  it("shows meters at 144 and 110 for the three-soldier scene, and every row is exactly w cells", () => {
    for (const w of [144, 110]) {
      expect(strip(w, false, ROSTER.slice(0, 3))).toEqual([" army  ◐ Iron ▓▓▓░░ 112k  ⚠ Igris ▓▓▓▓▓ 181k  ! Beru waiting grok: untested ▓▓░░░ 64k"]);
    }
    for (const w of [144, 110, 80, 44]) expect(Array.from(plain(stripRow(warTable(w, false, ROSTER)))).length).toBe(w);
  });

  it("steps down to tags, then folds soldiers that need nothing as +N more (44 columns)", () => {
    expect(strip(44)).toEqual([" army  ! Be waiting grok: untested  +5 more"]);
    expect(strip(44)[0]).not.toMatch(/working|idle|cold/);
  });

  it("keeps a late soldier who needs the owner, and counts overflow under /decisions", () => {
    const late = ROSTER.map((s) => (s.id === "bellion" ? { ...s, state: "wait" as const } : s));
    expect(strip(44, false, late)).toEqual([" army  +4 more  +2 · /decisions"]);
    const rows = strip(30, false, late);
    expect(rows[0]).toContain("/decisions");
    expect(rows[0]).toMatch(/\+\d+ (· )?\/decisions/);
    expect(Array.from(rows[0]).length).toBeLessThanOrEqual(30);
  });

  it("keeps both overflow counts and the decisions link with one idle and eight waiting soldiers (C1)", () => {
    const army = Array.from({ length: 9 }, (_, i) => ({ ...ROSTER[0], id: `s${i}`, name: `Soldier${i}`, tag: `S${i}`, state: i === 0 ? ("idle" as const) : ("wait" as const) }));
    const right = [{ text: "x".repeat(26) }];
    for (const [w, r] of [[44, []], [44, right], [60, right]] as const) {
      for (const ascii of [false, true]) {
        const row = plain(stripRow(warTable(w, ascii, army), [...r]));
        expect(stringWidth(row)).toBe(w);
        expect(row).toMatch(/\+1(?!\d)/);
        expect(row).toMatch(/\+\d+ ([·.] )?\/decisions/);
        if (r.length) expect(row.endsWith("x".repeat(26))).toBe(true);
      }
    }
  });

  it("keeps the whole /decisions link with ten waiting soldiers beside a 26-cell segment at 44 columns", () => {
    for (const waiting of [10, 11]) {
      const army = Array.from({ length: waiting + 1 }, (_, i) => ({ ...ROSTER[0], id: `s${i}`, name: `Soldier${i}`, tag: `S${i}`, state: i === 0 ? ("idle" as const) : ("wait" as const) }));
      for (const ascii of [false, true]) {
        const row = plain(stripRow(warTable(44, ascii, army), [{ text: "x".repeat(26) }]));
        expect(stringWidth(row)).toBe(44);
        expect(row.trimEnd().endsWith("x".repeat(26))).toBe(true);
        expect(row).toContain(`+1 +${waiting} /decisions`);
      }
    }
  });

  it("keeps the right-hand segment when the strip folds", () => {
    const right = [{ text: "$1.2" }];
    for (const w of [44, 30]) {
      const row = plain(stripRow(warTable(w, false, ROSTER), right));
      expect(stringWidth(row)).toBe(w);
      expect(row.endsWith("$1.2")).toBe(true);
    }
  });

  it("tells soldiers apart with no colour: ASCII tags are distinct and every glyph is ASCII", () => {
    const [row] = strip(70, true);
    expect(row).toBe(" army  * Ir  ! Ig  ! Be waiting grok: untested  o Tu  * Ka  . Bl");
    expect(row).toMatch(/^[\x20-\x7e]*$/);
    const tags = ROSTER.map((s) => s.tag);
    expect(new Set(tags).size).toBe(tags.length);
    for (const t of tags) expect(row).toContain(` ${t}`);
  });
});

describe("v2.1 pane header (HOST-4)", () => {
  it("is one line from 50 columns: name · id · model · queue, state on the right", () => {
    for (const w of [144, 110, 80]) {
      const rows = header("igris", w);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(/^ Igris · igris · gpt-6\.1-sol · 2 queued +⚠ near handoff$/);
    }
    expect(header("igris", 50)).toEqual([" Igris · igris · gpt-6… · 2 queued ⚠ near handoff"]);
    expect(header("tusk", 80)[0]).toMatch(/^ Tusk · tusk · gemini-3\.1-pro-high · 0 queued +○ idle$/);
  });

  it("keeps id, model and queue count across two lines at 44 columns", () => {
    expect(header("tusk", 44)).toEqual([" Tusk                                ○ idle", " tusk · gemini-3.1-pro-high · 0 queued"]);
    expect(header("igris", 44, true)).toEqual([" Igris                       ! near handoff", " igris . gpt-6.1-sol . 2 queued"]);
  });

  it("budgets name, id, model and queue as separate fields, keeping state and a whole queue count (C2)", () => {
    const long = { ...ROSTER[1], name: "Release Validation", id: "release-validation", queued: 2 };
    const intl = { ...ROSTER[1], name: "Igris", id: "international-release-check", queued: 2 };
    const none = { ...long, queued: 0 };
    for (const s of [long, intl, none]) {
      for (const w of [50, 44]) {
        for (const ascii of [false, true]) {
          const rows = headerRows(s, w, ascii).map(plain);
          for (const r of rows) expect(stringWidth(r)).toBe(w);
          const text = rows.join(" | ");
          expect(text).toContain(`${s.queued} queued`);
          expect(text).toMatch(/near handoff/);
          expect(text).toContain("gpt");
        }
      }
    }
  });

  it("cuts a long model with an ellipsis below 50 columns, never the name or the queue count", () => {
    expect(header("tusk", 30)[1]).toMatch(/^ tusk · gemini-3.1… · 0 queued$/);
    expect(header("beru", 30)[1]).toMatch(/^ beru · grok-4\.7 · 1 queued$/);
    expect(header("igris", 28)[1]).toMatch(/… · 2 queued$/);
  });
});

describe("v2.1 terminal cells", () => {
  it("measures a 50-column header with CJK name and model by cells and keeps the state visible", () => {
    const wide = { ...ROSTER[1], name: "イグリス", id: "igris-ホスト-name-xxxxx", model: "モデル" };
    for (const ascii of [false, true]) {
      const [row] = headerRows(wide, 50, ascii);
      expect(rowWidth(row)).toBe(50);
      expect(stringWidth(plain(row))).toBe(50);
      expect(plain(row)).toMatch(ascii ? /near handoff $/ : /⚠ near handoff $/);
    }
  });

  it("clips on grapheme boundaries and keeps every two-line row at exactly w cells", () => {
    const wide = { ...ROSTER[3], model: "模型模型模型模型模型" };
    for (const row of headerRows(wide, 24)) expect(stringWidth(plain(row))).toBe(24);
    expect(headerRows(wide, 24)[1]).toBeDefined();
  });
});

describe("v2.1 untrusted text", () => {
  it("shows a bidirectional control in a model or a task as a placeholder, never the control", () => {
    const evil = { ...ROSTER[0], name: "Ir‮on", model: "son⁦net" };
    const out = [...headerRows(evil, 80).map(plain), plain(stripRow(warTable(110, false, [evil])))].join("\n");
    expect(out).toContain("son<U+2066>net");
    expect(out).toContain("Ir<U+202E>on");
    expect(out).not.toMatch(/[‪-‮⁦-⁩]/);
    expect(safeText("lint‏ scan\u001b[2J")).toBe("lint<U+200F> scan<U+001B>[2J");
  });
});
