import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Command } from "commander";
import { OfficeClient } from "./client.js";
import type { TurnResult } from "./channel.js";
import { runPostOffice } from "./main.js";
import { findRepo, type HandoffChoice, type HandoffView } from "./postOffice.js";
import { readUsage, renderUsage } from "./usage.js";
import { boundPolicyLine } from "./policyLine.js";
import { isTrustRow, policyRowLines, SOLDIER_POLICY, trustHashes, type TrustRow } from "./trustRows.js";

// ARM-7, `sa live` side (M1b-28 part A). When the folder's policy files need the owner's trust, the post
// office answers an `open` or a `send` with a TrustAnswer instead of its usual result, and starts nothing.
// `sa live` prints the rows and asks the question; only the typed answer "Trust these files" sends a
// TrustRequest, carrying the card's identity and the full hash of every file row shown (a `gone` row carries
// the hash last trusted). The post office (part B) accepts only the card still waiting, records exactly those
// hashes and, if a file changed since the card, answers the repeated command with a new TrustAnswer. The rows hold text from the folder's files: print them escaped.
export type { TrustRow };
/** `card` is the identity the post office gave this card (#143 C4): an acceptance names it, so a stale one is refused. */
export interface TrustAnswer { trust: { card: string; rows: TrustRow[] } }
export interface TrustRequest { action: "trust"; card: string; hashes: string[] }
export type TrustDecision = { accepted: true } | { accepted: false; reason: string };
export interface TrustIo {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  client: { request(command: Record<string, unknown>): Promise<unknown> };
  /** Where the typed answer comes from when something else already owns `input`. */
  readLine?: () => Promise<string | undefined>;
  signal?: AbortSignal;
  /** Called with true while the card waits for the typed answer and its trust request, and false once that is settled. */
  onWait?: (waiting: boolean) => void;
}

export const TRUST_QUESTION = "Trust this folder's Shadow Army files?";
export const TRUST_ANSWER = "Trust these files";
const MAX_TRUST_ROUNDS = 5;
// SEC-6: every Unicode control (Cc) and format (Cf) character shows as a placeholder such as \u{1b} or \u{202e}.
// A row is one line, so newline and tab are escaped here too, and so are the line and paragraph separators.
const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
export const escaped = (text: string): string => text.replace(UNSAFE, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** The post office's trust answer, or undefined for any other result. A trust answer with a bad row, a hash that is not a full SHA-256, or no file row at all throws: nothing is shown or accepted on a guess. */
export function readTrustAnswer(result: unknown): TrustAnswer | undefined {
  const trust = (result as { trust?: unknown } | null | undefined)?.trust;
  if (trust === undefined) return undefined;
  const { rows, card } = (trust ?? {}) as { rows?: unknown; card?: unknown };
  if (typeof card !== "string" || !/^[\w-]{1,64}$/.test(card) || !Array.isArray(rows) || !rows.length || !rows.every(isTrustRow) || !rows.some((row: TrustRow) => row.kind === "file")) throw new Error("the post office's trust answer is malformed; nothing was accepted");
  return { trust: { card, rows } };
}

export function renderTrustRows(rows: TrustRow[]): string {
  return rows.flatMap((row) => row.kind === "file" && row.name === SOLDIER_POLICY ? policyRowLines(row, escaped).map((line) => `  ${line}`) : [row.kind === "file" ? `  ${row.state.padEnd(7)} ${escaped(row.name)}${row.soldier ? ` (${escaped(row.soldier)})` : ""}  ${escaped(row.hash.slice(0, 12))}`
    : row.kind === "soldier" ? `  ${[row.name, row.cli, row.model, row.autonomy].map(escaped).join(" \u{b7} ")}`
    : `  ${escaped(row.file)} server ${escaped(row.name)}: ${escaped(row.target)}`]).join("\n");
}

/** One typed line from `input`, read without readline so lines after it stay in the stream. Only a newline-terminated line counts; end of input gives undefined. */
function readTypedLine(input: NodeJS.ReadableStream, signal?: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Input that already ended or closed will not say so again: no listener added now could hear it.
    const stream = input as Readable;
    if (stream.readableEnded || stream.destroyed || stream.closed) return resolve(undefined);
    let held = Buffer.alloc(0);
    const finish = (line?: string, rest?: Buffer): void => {
      input.off("data", onData); input.off("end", onEnd); input.off("close", onEnd); input.off("error", onEnd);
      signal?.removeEventListener("abort", onEnd);
      input.pause();
      if (rest?.length) (input as Readable).unshift(rest);
      resolve(line);
    };
    const onEnd = (): void => finish();
    const onData = (chunk: Buffer | string): void => {
      held = Buffer.concat([held, Buffer.from(chunk)]);
      const end = held.indexOf(0x0a);
      if (end < 0) return;
      const line = held.subarray(0, end).toString("utf8");
      finish(line.endsWith("\r") ? line.slice(0, -1) : line, held.subarray(end + 1));
    };
    if (signal?.aborted) return resolve(undefined);
    input.on("data", onData); input.on("end", onEnd); input.on("close", onEnd); input.on("error", onEnd);
    signal?.addEventListener("abort", onEnd, { once: true });
    input.resume();
  });
}

/** Prints the card and asks. Only the exact typed line "Trust these files" sends the TrustRequest; anything else accepts nothing and says why. */
export async function askTrust(answer: TrustAnswer, io: TrustIo): Promise<TrustDecision> {
  const { card, rows } = readTrustAnswer(answer)!.trust;
  io.output.write(`${renderTrustRows(rows)}\n${TRUST_QUESTION}\n  1. Not now\n  2. ${TRUST_ANSWER}\nType "${TRUST_ANSWER}" exactly to accept. Anything else accepts nothing.\n> `);
  // The wait lasts until the answer is settled, trust request included: Ctrl+C in that window ends the exchange.
  io.onWait?.(true);
  try {
    const line = await (io.readLine ? io.readLine() : readTypedLine(io.input, io.signal));
    // Ctrl+C before the request is sent records nothing; once it is sent, the caller's next check stops the replay.
    if (line === TRUST_ANSWER && !io.signal?.aborted) {
      const request: TrustRequest = { action: "trust", card, hashes: trustHashes(rows) };
      await io.client.request(request as unknown as Record<string, unknown>);
      return { accepted: true };
    }
    io.output.write("\n");
    const why = io.signal?.aborted ? "it was interrupted"
      : line === undefined ? "input ended before an answer"
      : line === "" ? "an empty line accepts nothing"
      : line === "Not now" ? "you chose Not now"
      : `"${escaped(line)}" is not exactly "${TRUST_ANSWER}"`;
    return { accepted: false, reason: `Nothing was started: ${why}. The army waits for you to trust this folder's Shadow Army files.` };
  } finally { io.onWait?.(false); }
}

/** The post office's own refusals of a trust request whose card is not the one waiting: the card was replaced, or its hashes are not the card's. Neither accepted anything (postOffice.ts `trust`). */
export const STALE_CARD = /no longer the one waiting|hashes are not the ones the trust card showed/;
const cardKey = ({ trust: { card, rows } }: TrustAnswer): string => `${card}|${trustHashes(rows).join()}`;

/**
 * Sends `command`; while the post office answers with a trust card, asks, and repeats the command once the owner accepts. After the last card's accepted answer the command is repeated too; a card after that is not shown, because nothing could follow it.
 * A card the post office refuses as stale (F8) does not drop the command: it is sent again, answered with the fresh card, and runs once the owner trusts that one, with its own typed answer.
 * The same card refused again stops, with the command said to be unsent.
 */
export async function requestWithTrust<T>(command: Record<string, unknown>, io: TrustIo): Promise<{ done: true; result: T } | { done: false; reason: string }> {
  let refused: string | undefined;
  for (let round = 0; round <= MAX_TRUST_ROUNDS; round++) {
    if (io.signal?.aborted) return { done: false, reason: "Nothing was started: it was interrupted. The army waits for you to trust this folder's Shadow Army files." };
    const result = await io.client.request(command);
    const answer = readTrustAnswer(result);
    if (!answer) return { done: true, result: result as T };
    if (round === MAX_TRUST_ROUNDS) break;
    if (refused === cardKey(answer)) return { done: false, reason: "Nothing was started: the post office refused this card as stale again, so your command was not sent. Run it again." };
    let decision: TrustDecision;
    try { decision = await askTrust(answer, io); }
    catch (error) {
      if (!STALE_CARD.test(error instanceof Error ? error.message : String(error))) throw error;
      refused = cardKey(answer);
      io.output.write("\nThat answer accepted nothing: the card was replaced while you answered. Sending your command again; a current card, if there is one, needs its own answer.\n");
      continue;
    }
    if (!decision.accepted) return { done: false, reason: decision.reason };
    refused = undefined;
  }
  return { done: false, reason: "Nothing was started: the folder's files changed again after each answer, so your command was not sent. Run it again once they are settled." };
}

const POLICY_LINES = new Set(["policy", "soldier_policy", "policy_note"]);

const HANDOFF_KEYS: Record<HandoffChoice, string> = { accept: "/handoff accept", edit: "/handoff edit", retry: "/handoff retry", "keep going": "/handoff go" };
const HANDOFF_WORDS: Record<string, HandoffChoice> = { accept: "accept", a: "accept", go: "keep going", g: "keep going", retry: "retry", r: "retry" };
const HANDOFF_DONE: Record<HandoffChoice, string> = { accept: "starts a fresh session with its summary", edit: "starts a fresh session with your summary",
  retry: "is asked for its summary again", "keep going": "keeps going; it is asked again after 20k more" };

/** SES-4: the handoff card as `sa live` prints it. The summary is escaped line by line for display only; the post office keeps the raw text (review 315 C2). */
export function renderHandoff(soldier: string, view: HandoffView | null | undefined): string {
  const name = escaped(soldier);
  if (!view) return `${name} has no handoff card open.`;
  if (view.state === "preparing handoff") return `${name} reached its handoff line and is writing its handoff summary; messages to it are held.`;
  return [
    `Handoff ready: ${name} ${view.summary === undefined ? `wrote no summary (${escaped(view.reason ?? "none was written")})` : "wrote its summary"}; messages to it are held until you choose (${view.held} waiting).`,
    ...(view.summary === undefined ? [] : view.summary.split(/\r?\n/).map((line) => `  ${escaped(line)}`)),
    view.choices.map((choice) => HANDOFF_KEYS[choice]).join(" · "),
  ].join("\n");
}

/** Review 320 C1: Ctrl+C on a send the card holds names only the choices that card offers; while it is written there are none yet. */
export function heldSendLine(soldier: string, view: HandoffView | undefined): string {
  const keys = (view?.choices ?? []).map((choice) => HANDOFF_KEYS[choice]);
  const answer = keys.length > 1 ? `answer with ${keys.slice(0, -1).join(", ")} or ${keys[keys.length - 1]} (/handoff shows the card)`
    : keys.length ? `answer with ${keys[0]} (/handoff shows the card)` : view ? "its choices come once its summary is written (/handoff shows the card)" : "/handoff shows the card and its choices";
  return `${escaped(soldier)}'s handoff card is still up, so the send stays held: ${answer}, or leave with /exit.`;
}

/** SES-4: answers the card with the War Table's own call; the summary goes to the post office raw. */
export async function chooseHandoff(client: Pick<OfficeClient, "request">, soldier: string, choice: HandoffChoice, summary?: string): Promise<void> {
  try {
    await client.request({ action: "handoff_choice", soldier, choice, ...(summary === undefined ? {} : { summary }) });
    console.log(`${escaped(soldier)} ${HANDOFF_DONE[choice]}.`);
  } catch (error) { console.error(`could not ${choice === "keep going" ? "keep going on" : choice} ${escaped(soldier)}'s handoff: ${error instanceof Error ? error.message : String(error)}`); }
}

/** One `/handoff` line: alone it shows the card; a choice answers it. `edit` returns "edit": the lines that follow are the new summary, up to a line holding only ".". */
export async function handoffLine(client: Pick<OfficeClient, "request">, soldier: string, word: string): Promise<"edit" | undefined> {
  if (word === "edit" || word === "e") { console.log("Type the new summary; a line holding only . sends it (an empty one starts nothing)."); return "edit"; }
  const choice = HANDOFF_WORDS[word];
  if (choice) { await chooseHandoff(client, soldier, choice); return undefined; }
  if (word) { console.error("use /handoff, /handoff accept, /handoff edit, /handoff go or /handoff retry"); return undefined; }
  try { console.log(renderHandoff(soldier, await client.request<HandoffView | null>({ action: "handoff", soldier }))); }
  catch (error) { console.error(`could not read ${escaped(soldier)}'s handoff: ${error instanceof Error ? error.message : String(error)}`); }
  return undefined;
}

export function renderLiveResult(result: TurnResult): string {
  const text = result.text.split(/\r?\n/).slice(0, 5).join("\n");
  return result.status === "completed" ? text || result.status
    : `${result.status}: ${result.error?.message ?? "turn stopped"}${text ? `\nPartial reply:\n${text}` : ""}`;
}

export function registerLiveCommand(program: Command): void {
  program.command("post-office", { hidden: true })
    .description("internal authenticated post office; credential supplied on stdin")
    .option("--cwd <dir>", "repository folder", process.cwd())
    .action(async (options: { cwd: string }) => { await runPostOffice({ cwd: options.cwd }); });
  program.command("live <soldier> [task...]")
    .description("open a persistent Claude soldier in a private read-only worktree")
    .option("--cwd <dir>", "repository folder", process.cwd())
    .option("--json", "machine-readable result for a single task")
    .action(async (soldier: string, task: string[], options: { cwd: string; json?: boolean }) => {
      if (options.json && !task.length) throw new Error("--json requires a task");
      // SES-4 (review 319 C1): a handoff card is up, so a send waits on its answer and Ctrl+C alone cannot end it.
      let cardUp = false;
      // SES-4: only the interactive form can answer a handoff card, so only it asks for the hold; a single task never waits on one.
      const client: OfficeClient = new OfficeClient({ cwd: options.cwd, ...(task.length ? {} : { handoffHold: true }), onEvent: (event) => {
        const state = event.type === "handoff" && event.data && typeof event.data === "object" ? (event.data as { state?: unknown }).state : undefined;
        if (state !== undefined) cardUp = state === "preparing handoff" || state === "handoff ready";
        if (state === "preparing handoff") console.log(renderHandoff(event.soldier ?? soldier, { state, held: 0, choices: [] }));
        if (state === "handoff ready") void handoffLine(client, event.soldier ?? soldier, "");
        // ARM-9: the policy start lines, on stderr so `--json` keeps stdout to the result.
        const line = POLICY_LINES.has(event.type) && event.data && typeof event.data === "object" ? (event.data as { message?: unknown }).message : undefined;
        if (typeof line === "string" && line) console.error(`policy: ${boundPolicyLine(line)}`);
        if (event.type === "approval") console.error(`Owner response needed: ${JSON.stringify(event.data)}\n${task.length ? "Interrupt with Ctrl+C; use the interactive form to answer native requests." : "Use /answer <request_id> <native JSON response>, or /stop."}`);
      } });
      let turnRequested = false;
      let cancelled = false;
      let closeInput: (() => void) | undefined;
      // The trust question may be waiting on the terminal while Ctrl+C arrives; both ways of waiting end then.
      // `asking` is the command's whole exchange (it may be a dispatched turn); `waiting` is only the time the card waits for an answer.
      let asking: AbortController | undefined;
      let waiting = false;
      // Ctrl+C reached a card that waited for its answer: the exchange ends declined, and that exits 130, not 1.
      let interrupted = false;
      let inputEnded = false;
      let lineTaker: ((line: string | undefined) => void) | undefined;
      const stopAsking = () => { asking?.abort(); const take = lineTaker; lineTaker = undefined; take?.(undefined); };
      // With --json, stdout holds only the result: the card and its question go to stderr.
      const promptOutput = options.json ? process.stderr : process.stdout;
      const ask = async <T>(command: Record<string, unknown>, readLine?: () => Promise<string | undefined>) => {
        asking = new AbortController(); interrupted = false;
        try { return await requestWithTrust<T>(command, { input: process.stdin, output: promptOutput, client, readLine, signal: asking.signal, onWait: (on) => { waiting = on; } }); }
        finally { asking = undefined; waiting = false; }
      };
      // End of input answers a waiting card with no line (so it says "input ended"); with no card waiting it stops the exchange.
      const endInput = () => { const take = lineTaker; lineTaker = undefined; if (take) take(undefined); else asking?.abort(); };
      const onStop = () => {
        if (!turnRequested) {
          cancelled = true;
          process.exitCode = 130;
          stopAsking();
          closeInput?.();
          void client.close().catch(() => {});
        } else if (waiting) { interrupted = true; stopAsking(); }
        else {
          // Ctrl+C before a card arrives still counts when the card does: it is declined, not asked.
          interrupted = true; asking?.abort();
          void client.request({ action: "interrupt", soldier }).catch(() => {});
          // The line is built from the card as the office shows it now, so it never offers a choice the card refuses; a failed read names none.
          if (cardUp) void client.request<HandoffView | null>({ action: "handoff", soldier }).catch(() => undefined)
            .then((view) => { if (cardUp && view !== null) console.error(heldSendLine(soldier, view)); });
        }
      };
      process.on("SIGINT", onStop);
      const show = (result: TurnResult) => {
        console.log(options.json ? JSON.stringify(result, null, 2) : renderLiveResult(result));
        if (result.status !== "completed") process.exitCode = 1;
      };
      const declined = (reason: string) => { console.error(reason); process.exitCode = interrupted ? 130 : 1; };
      try {
        const opened = await ask({ action: "open", soldier });
        if (cancelled) return;
        if (!opened.done) return declined(opened.reason);
        if (task.length) {
          turnRequested = true;
          try {
            const sent = await ask<TurnResult>({ action: "send", soldier, text: task.join(" ") });
            if (sent.done) show(sent.result); else declined(sent.reason);
          }
          finally { turnRequested = false; }
        }
        else {
          const input = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
          closeInput = () => input.close();
          input.on("SIGINT", onStop);
          try {
            if (process.stdin.isTTY) { console.log("/stop interrupts the turn; /handoff shows or answers a handoff card; /sessions shows today's usage; /exit closes the session."); input.setPrompt(`${soldier}> `); input.prompt(); }
            let active: Promise<void> | undefined;
            // SES-4: the new summary's lines while `/handoff edit` collects them.
            let editing: string[] | undefined;
            // While the trust question waits, the next typed line is its answer, not a task.
            // A card that arrives once the input has ended (or Ctrl+C came) gets no answer, instead of waiting for a line that cannot come.
            const takeLine = () => new Promise<string | undefined>((resolve) => { if (inputEnded || cancelled) resolve(undefined); else lineTaker = resolve; });
            for await (const text of input) {
              if (lineTaker) { const take = lineTaker; lineTaker = undefined; take(text); continue; }
              if (text.trim() === "/exit") break;
              // SES-4: read before the "working" check, so the card is answered while a held send waits on it.
              if (editing) {
                if (text.trim() !== ".") { editing.push(text); continue; }
                const summary = editing.join("\n").trim();
                editing = undefined;
                if (summary) await chooseHandoff(client, soldier, "edit", summary); else console.error("an empty summary starts nothing; the card stays");
                continue;
              }
              const handoff = /^\/handoff(?:\s+([\s\S]*))?$/.exec(text.trim());
              if (handoff) { if (await handoffLine(client, soldier, (handoff[1] ?? "").trim()) === "edit") editing = []; continue; }
              if (text.trim() === "/stop") { await client.request({ action: "interrupt", soldier }); continue; }
              // SES-7: today's usage from the post office's session logs; reading files only, so it answers while a turn runs.
              if (text.trim() === "/sessions") {
                try { console.log(renderUsage(await readUsage(join(findRepo(options.cwd).workTree, ".shadow", "v2", "logs")))); } catch (error) { console.error(String(error)); }
                continue;
              }
              if (text.startsWith("/answer ")) {
                const match = /^\/answer\s+(\S+)\s+([\s\S]+)$/.exec(text);
                try {
                  if (!match) throw new Error("use /answer <request_id> <native JSON response>");
                  await client.request({ action: "approval", soldier, requestId: match[1], response: JSON.parse(match[2]!) });
                } catch (error) { console.error(String(error)); }
                continue;
              }
              if (!text.trim()) continue;
              if (active) { console.error("The soldier is working. Use /stop, or wait for its reply."); continue; }
              if (cancelled) break;
              turnRequested = true;
              active = ask<TurnResult>({ action: "send", soldier, text }, takeLine).then((sent) => { if (sent.done) show(sent.result); else declined(sent.reason); }).catch((error: unknown) => { console.error(String(error)); process.exitCode = 1; }).finally(() => { active = undefined; turnRequested = false; if (process.stdin.isTTY) input.prompt(); });
            }
            // Closing the caller ends pending work, instead of waiting indefinitely for another turn.
            inputEnded = true;
            endInput();
            await client.close();
            await active;
          } finally { input.close(); }
        }
      } catch (error) {
        if (!cancelled) {
          console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        }
      } finally { process.off("SIGINT", onStop); await client.close(); }
    });
}
