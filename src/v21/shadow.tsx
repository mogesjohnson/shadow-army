// The War Table app: full screen, redrawn on resize. Live by default (its own post office, as `sa live`); `--fixtures` keeps the recorded demo.
// Keys are the reducer in ui/keys.ts; live adds 1-3 on a pinned decision and s to stop the working soldier.
import React, { useState } from "react";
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
import { WarTable } from "./ui/WarTable.js";
import { liveSource } from "./live/source.js";
import { openLive, useLive, type LiveModel } from "./live/useLive.js";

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

/** The work and needs screens from the office; summary, ledger and replay stay on fixtures until their own tasks (T5, T6). */
export function Live({ model, size }: { model: LiveModel; size?: { columns: number; rows: number } }) {
  const window = useWindowSize();
  const { columns, rows } = size ?? window;
  const { exit } = useApp();
  const [state, setState] = useState(INITIAL);
  const { view, scene } = useLive(model, columns);
  useInput((input, key) => {
    // Only where the pinned card is drawn: the fixture screens never answer or stop the real office.
    const live = (state.screen === "work" || state.screen === "needs") && state.focus === "pane" && !state.prefix && !key.ctrl;
    if (live && (input === "1" || input === "2" || input === "3")) { void model.answer(Number(input) as 1 | 2 | 3); return; }
    if (live && input === "s") { void model.stop(); return; }
    const next = press(state, input, { ctrl: key.ctrl, escape: key.escape, tab: key.tab });
    if (next.quit) exit();
    else setState(next);
  });
  switch (state.screen) {
    case "summary": return <Summary view={finishedTable(columns)} scene={FINISHED_SCENE} summary={SUMMARY} height={rows} />;
    case "ledger": return <Ledger view={finishedTable(columns)} scene={LEDGER_SCENE} ledger={LEDGER} height={rows} />;
    case "replay": return <Replay view={replayTable(columns)} scene={REPLAY_SCENE} replay={REPLAY} height={rows} />;
    default: return <WarTable view={view} scene={scene} height={rows} />;
  }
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
  try { await render(<Live model={model} />, opts).waitUntilExit(); } finally { console.error("closing the post office…"); await model.close(); }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2), process.cwd()).then((code) => { process.exitCode = code; });
}
