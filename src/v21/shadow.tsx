// The War Table app: full screen, redrawn on resize. Live by default (its own post office, as `sa live`); `--fixtures` keeps the recorded demo.
// Keys are the reducer in ui/keys.ts; live adds 1-3 on a pinned decision, s to stop the working soldier, and a, e, g on a ready handoff card (SES-4).
import React, { useMemo, useState } from "react";
import { pathToFileURL } from "node:url";
import { render, useApp, useInput, useWindowSize } from "ink";
import {
  FINISHED_SCENE, LEDGER, LEDGER_SCENE, NEEDS_SCENE, REPLAY, REPLAY_SCENE, ROSTER, SUMMARY, WORK_SCENE,
  finishedTable, needsSoldiers, replayTable, warTable,
} from "./ui/fixture.js";
import { INITIAL, press } from "./ui/keys.js";
import { Ledger } from "./ui/Ledger.js";
import { Replay } from "./ui/Replay.js";
import { Summary } from "./ui/Summary.js";
import { Trust } from "./ui/Trust.js";
import { safeText } from "./ui/model.js";
import type { Summary as SummaryData } from "./ui/summaryRows.js";
import { WarTable } from "./ui/WarTable.js";
import { officeRoot, replayProps } from "./live/replay.js";
import { liveSource } from "./live/source.js";
import { openLive, useLive, type LiveModel } from "./live/useLive.js";

const NONE: SummaryData = { from: "-", report: "no usage reported", answered: "no answer has come back yet", changes: "none", tests: "not reported", applied: "nothing to apply", worktrees: [] };

function Fixtures() {
  const { columns, rows } = useWindowSize();
  const { exit } = useApp();
  const [state, setState] = useState(INITIAL);
  useInput((input, key) => {
    const next = press(state, input, { ctrl: key.ctrl, escape: key.escape, tab: key.tab });
    if (next.quit) exit();
    else setState(next);
  });
  switch (state.screen) {
    case "needs": return <WarTable view={warTable(columns, false, needsSoldiers)} scene={NEEDS_SCENE} height={rows} />;
    case "summary": return <Summary view={finishedTable(columns)} scene={FINISHED_SCENE} summary={SUMMARY} height={rows} />;
    case "ledger": return <Ledger view={finishedTable(columns)} scene={LEDGER_SCENE} ledger={LEDGER} height={rows} />;
    case "replay": return <Replay view={replayTable(columns)} scene={REPLAY_SCENE} replay={REPLAY} height={rows} />;
    default: return <WarTable view={warTable(columns, false, ROSTER)} scene={WORK_SCENE} height={rows} />;
  }
}

/** The work, needs, summary and ledger screens from the office; replay reads the run's session logs on disk (T6). */
export function Live({ model, size, root }: { model: LiveModel; size?: { columns: number; rows: number }; /** The office's root, where it writes its logs; the folder `sa` started in when not given. */ root?: string }) {
  const window = useWindowSize();
  const { columns, rows } = size ?? window;
  const { exit } = useApp();
  const [state, setState] = useState(INITIAL);
  const { view, scene } = useLive(model, columns);
  // Read from disk once on entering the replay screen, not on every live tick.
  const replayed = useMemo(() => (state.screen === "replay" ? replayProps(root ?? process.cwd(), view.soldiers, columns, view.ascii) : undefined), [state.screen, columns]); // eslint-disable-line
  const [typed, setTyped] = useState("");
  const [editing, setEditing] = useState<{ soldier: string; text: string }>();
  const trust = model.trust(typed);
  const fin = model.finish(), done = { ...view, decisions: [], handoffs: [] };
  useInput((input, key) => {
    model.dismiss(); // a notice lasts until the next key, then the key hint is back
    // The office waits on the owner's trust: every key is the typed answer, so none reaches the army's keys.
    if (trust) {
      if (key.ctrl && input === "c") { exit(); return; }
      if (key.return) { const line = typed; setTyped(""); void model.answerTrust(line); return; }
      if (key.escape) { setTyped(""); return; }
      if (key.backspace || key.delete) { setTyped(typed.slice(0, -1)); return; }
      if (input === "q" && !typed) { exit(); return; }
      const text = input.replace(/\p{Cc}/gu, "");
      if (text && !key.ctrl && !key.meta) setTyped(typed + text);
      return;
    }
    // SES-4: e opened the soldier's summary as one line; every key edits it until enter starts the fresh session or esc leaves the card as it was.
    if (editing) {
      if (key.ctrl && input === "c") { exit(); return; }
      if (key.return) { setEditing(undefined); void model.edit(editing.soldier, editing.text); return; }
      if (key.escape) { setEditing(undefined); return; }
      if (key.backspace || key.delete) { setEditing({ ...editing, text: Array.from(editing.text).slice(0, -1).join("") }); return; }
      const text = input.replace(/\p{Cc}/gu, "");
      if (text && !key.ctrl && !key.meta) setEditing({ ...editing, text: editing.text + text });
      return;
    }
    // Only where the pinned card is drawn: the fixture screens never answer or stop the real office.
    const live = (state.screen === "work" || state.screen === "needs") && state.focus === "pane" && !state.prefix && !key.ctrl;
    if (live && (input === "1" || input === "2" || input === "3")) { void model.answer(Number(input) as 1 | 2 | 3); return; }
    if (live && input === "s") { void model.stop(); return; }
    // SES-4: the ready handoff card the hint names: a accepts, g keeps going, e edits the summary first.
    if (live && (input === "a" || input === "g")) { void model.handoff(input === "a" ? "accept" : "keep going"); return; }
    if (live && input === "e") { void model.startEdit().then((line) => { if (line) setEditing(line); }); return; }
    // The finished screens are reached from the work screen by t, and esc leaves them (the fixture flow reached them by answering).
    if (state.focus === "pane" && !state.prefix && !key.ctrl && input === "t" && state.screen === "work") { setState({ ...state, screen: "summary" }); return; }
    if (key.escape && state.screen === "summary") { setState({ ...state, screen: "work" }); return; }
    const next = press(state, input, { ctrl: key.ctrl, escape: key.escape, tab: key.tab });
    if (next.quit) exit();
    else setState(next);
  });
  if (trust) return <Trust scene={trust} width={columns} height={rows} ascii={view.ascii} />;
  switch (state.screen) {
    case "summary": return <Summary view={done} scene={{ ...scene, pinned: undefined, hint: "t shows the ledger" }} summary={fin.summary ?? NONE} height={rows} />;
    case "ledger": return <Ledger view={done} scene={{ ...scene, pinned: undefined, hint: "the ledger counts briefs, answers, peak context, time and cost per soldier" }} ledger={fin.ledger} height={rows} />;
    case "replay": return <Replay {...replayed!} height={rows} />;
    default: return <WarTable view={view} scene={editing ? { ...scene, hint: editHint(editing, columns) } : scene} height={rows} />;
  }
}

/** SES-4: the edit line in the hint, its end kept in view as it grows. */
function editHint(e: { soldier: string; text: string }, columns: number): string {
  const head = `edit ${e.soldier}'s summary · enter starts it fresh · esc cancels: `;
  // The text stays raw for the office; the CLI's control and format characters show as <U+XXXX>, never reach the terminal raw.
  const chars = Array.from(safeText(e.text));
  const room = Math.max(10, columns - head.length - 4);
  return `${head}${chars.length > room ? `…${chars.slice(-room + 1).join("")}` : chars.join("")}▏`;
}

/** Starts the app; resolves with the exit code. A held office prints its message and exits 1 without drawing. */
export async function main(argv: string[], cwd: string): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error("shadow needs an interactive terminal."); return 1; }
  const opts = { alternateScreen: true, exitOnCtrlC: false };
  if (argv.includes("--fixtures")) { await render(<Fixtures />, opts).waitUntilExit(); return 0; }
  const model = openLive((tap) => liveSource(cwd, { tap }));
  try { await model.start(); } catch (error) {
    await model.close().catch(() => {});
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  try { await render(<Live model={model} root={officeRoot(cwd)} />, opts).waitUntilExit(); } finally { console.error("closing the post office…"); await model.close(); }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2), process.cwd()).then((code) => { process.exitCode = code; });
}
