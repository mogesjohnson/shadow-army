import { describe, expect, it } from "vitest";
import type { OfficeEvent } from "../../v2/postOffice.js";
import { delivery, opened } from "./events.fixture.js";
import { emptyFinish, foldFinish, toFinish, type FinishState } from "./finish.js";

const run = (events: [OfficeEvent, number][], from: FinishState = emptyFinish()) => events.reduce((s, [e, at]) => foldFinish(s, e, at), from);
const withWrite = (soldier: string, write: unknown, extra: Record<string, unknown> = {}): OfficeEvent =>
  ({ soldier, type: "delivery", data: { state: "answered", result: { status: "completed", text: "x", summary: "added the toggle", write, ...extra } } });
const WRITE = { branch: "shadow/iron", worktree: "/w/iron", inScope: ["a.ts", "b.ts"], outOfScope: [], applicable: true, apply: { applied: true, files: [{ change: "M", path: "a.ts" }, { change: "A", path: "b.ts" }] } };
const view = (s: FinishState) => toFinish(s, [{ id: "iron", name: "Iron" }, { id: "igris", name: "Igris" }]);

describe("T5 summary", () => {
  it("shows nothing before a delivery", () => {
    expect(view(emptyFinish()).summary).toBeUndefined();
    expect(view(emptyFinish()).ledger).toEqual([]);
  });
  it("a delivery gives the soldier's summary, its write and apply, and usage", () => {
    const s = run([[opened("iron"), 0], [withWrite("iron", WRITE, { usage: { inputTokens: 1200, outputTokens: 340, costUsd: 0.41, raw: {} } }), 5000]]);
    const sum = view(s).summary!;
    expect(sum.from).toBe("iron");
    expect(sum.answered).toBe("added the toggle");
    expect(sum.changes).toBe("2 files on shadow/iron");
    expect(sum.applied).toBe("2 files applied: a.ts, b.ts");
    expect(sum.report).toMatch(/1\.2k in · 340 out · \$0\.41/);
    expect(sum.worktrees).toEqual([{ soldier: "iron", line: "2 files on shadow/iron · applied ✓" }]);
  });
  it("a turn that was not applied says why; a read-only turn has no write", () => {
    const refused = { ...WRITE, apply: { applied: false, reason: "your folder has edits to a.ts", clashes: ["a.ts"] } };
    expect(view(run([[withWrite("iron", refused), 1]])).summary!.applied).toBe("not applied: your folder has edits to a.ts");
    const s = run([[delivery("iron"), 1]]);
    expect(view(s).summary).toMatchObject({ changes: "none", applied: "nothing to apply", worktrees: [] });
  });
  it("an interrupted delivery is shown as interrupted", () => {
    const s = run([[delivery("iron", undefined, "interrupted"), 1]]);
    expect(view(s).summary!.answered).toMatch(/^interrupted · /);
  });
  it("a failed apply cleanup is a warning with its own label, never a clean applied", () => {
    const cleanup = "the temporary patch folder C:/tmp/sa-apply-1 could not be removed: EBUSY";
    const s = run([[withWrite("iron", { ...WRITE, apply: { ...WRITE.apply, cleanup } }), 1]]);
    expect(view(s).summary!.applied).toMatch(/2 files applied: a\.ts, b\.ts; ⚠ cleanup left behind: .*sa-apply-1.*EBUSY/);
    const line = view(s).summary!.worktrees[0]!.line;
    expect(line).toContain("cleanup failed");
    expect(line).not.toContain("applied ✓");
  });
  it("a cleanup failure on a turn that was not applied is still a warning, never a clean label", () => {
    const cleanup = "the temporary patch folder C:/tmp/sa-apply-2 could not be removed: EBUSY";
    const refused = { ...WRITE, apply: { applied: false, reason: "your folder has edits to a.ts", clashes: ["a.ts"], cleanup } };
    const s = run([[withWrite("iron", refused), 1]]);
    expect(view(s).summary!.applied).toMatch(/^not applied: your folder has edits to a\.ts; ⚠ cleanup left behind: .*sa-apply-2.*EBUSY/);
    const line = view(s).summary!.worktrees[0]!.line;
    expect(line).toBe("2 files on shadow/iron · not applied, ⚠ cleanup failed");
  });
  it("a cleanup failure on a turn that may still be changed keeps the may-still-be-changed label", () => {
    const cleanup = "the temporary patch folder C:/tmp/sa-apply-3 could not be removed: EBUSY";
    const left = { ...WRITE, apply: { applied: false, reason: "git failed", clashes: [], left: ["a.ts"], cleanup } };
    const s = run([[withWrite("iron", left), 1]]);
    expect(view(s).summary!.applied).toMatch(/NOT cleanly applied, may still be changed: a\.ts; .*; ⚠ cleanup left behind: .*sa-apply-3/);
    const line = view(s).summary!.worktrees[0]!.line;
    expect(line).toBe("2 files on shadow/iron · folder may be changed, ⚠ cleanup failed");
    expect(line).not.toContain("applied ✓");
  });
  it("a log failure after the apply is shown", () => {
    const s = run([[withWrite("iron", WRITE, { logFailure: "disk full" }), 1]]);
    expect(view(s).summary!.applied).toMatch(/log failed: disk full/);
  });
});

describe("T5 ledger and cost", () => {
  it("counts briefs and answers, peak context and time per soldier", () => {
    const s = run([
      [opened("iron"), 0],
      [{ soldier: "iron", type: "usage", data: { scope: "main", contextTokens: 112_000 } }, 1000],
      [delivery("iron", { costUsd: 0.2, raw: {} }), 61_000],
      [{ soldier: "iron", type: "text", data: "again" }, 70_000],
      [delivery("iron", { costUsd: 0.1, raw: {} }, "interrupted"), 80_000],
    ]);
    const [l] = view(s).ledger;
    expect(l).toMatchObject({ soldier: "iron", briefs: 2, answers: 1, peakK: 112, time: "1:10" });
    expect(l!.costUsd).toBeCloseTo(0.3);
  });
  it("review 199 C4: an estimated cost is labeled and never summed with the reported one", () => {
    const s = run([
      [delivery("iron", { costUsd: 0.2, raw: {} }), 1],
      [delivery("iron", { costUsd: 0.5, costSource: "native_cli_estimate", raw: {} }), 2],
    ]);
    const [l] = view(s).ledger;
    expect(l!.costUsd).toBe(0.2);
    expect(l!.outcome.text).toMatch(/estimate \$0\.50/);
    expect(view(s).summary!.report).toMatch(/estimate \$0\.50/);
    expect(view(s).summary!.report).not.toMatch(/\$0\.70/);
  });
  it("estimates of earlier turns stay in the ledger beside a later reported cost", () => {
    const s = run([[delivery("iron", { costUsd: 0.5, costSource: "native_cli_estimate", raw: {} }), 1], [delivery("iron", { costUsd: 0.2, raw: {} }), 2]]);
    expect(view(s).ledger[0]).toMatchObject({ costUsd: 0.2, outcome: { text: expect.stringMatching(/estimate \$0\.50/) } });
  });
  it("newlines become spaces; a later turn without a write drops the stale worktree line; a failed rollback and an interrupt's error are shown", () => {
    const multi: OfficeEvent = { soldier: "iron", type: "delivery", data: { state: "answered", result: { status: "completed", summary: "Added toggle.\nTests pass." } } };
    expect(view(run([[multi, 1]])).summary!.answered).toBe("Added toggle. Tests pass.");
    expect(view(run([[withWrite("iron", WRITE), 1], [delivery("iron"), 2]])).summary!.worktrees).toEqual([]);
    const left = { ...WRITE, apply: { applied: false, reason: "git failed", clashes: [], left: ["a.ts"] } };
    expect(view(run([[withWrite("iron", left), 1]])).summary!.applied).toMatch(/NOT cleanly applied, may still be changed: a\.ts/);
    const cut: OfficeEvent = { soldier: "iron", type: "delivery", data: { state: "interrupted", result: { status: "interrupted", text: "", error: { kind: "other", message: "processes may still be running" } } } };
    expect(view(run([[cut, 1]])).ledger[0]!.outcome.text).toMatch(/interrupted: other: processes may still be running/);
  });
  it("no cost is left out, not shown as zero", () => {
    const s = run([[delivery("iron"), 1]]);
    expect(view(s).ledger[0]!.costUsd).toBeUndefined();
    expect(view(s).summary!.report).not.toMatch(/\$/);
  });
  it("a soldier with no delivery has no line; a failed turn is marked", () => {
    const failed: OfficeEvent = { soldier: "igris", type: "delivery", data: { state: "answered", result: { status: "failed", text: "", error: { kind: "transport", message: "stream dropped" } } } };
    const l = view(run([[failed, 1]])).ledger;
    expect(l.map((x) => x.soldier)).toEqual(["igris"]);
    expect(l[0]!.outcome).toMatchObject({ mark: "!" });
    expect(l[0]!.outcome.text).toMatch(/stream dropped/);
  });
  it("odd shapes never crash and text is made safe", () => {
    const odd: OfficeEvent = { soldier: "iron", type: "delivery", data: { result: { summary: "\u001b[31mred\u001b[0m", usage: { costUsd: "x", inputTokens: -1 }, write: { branch: 5 } } } };
    const s = run([[odd, 1], [{ soldier: "iron", type: "delivery", data: null }, 2], [{ type: "delivery", data: {} }, 3]]);
    expect(() => view(s)).not.toThrow();
    expect(JSON.stringify(view(s))).not.toContain("\u001b");
  });
});
