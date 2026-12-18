import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Roster, SoldierSpec } from "../core/roster.js";
import { applyAudited } from "./apply.js";
import type { AppliedFile, ApplyResult } from "../workspace/apply.js";
import { diffState, MAX_HASHED, type RepoState } from "../workspace/guard.js";
import { splitZ } from "../workspace/git.js";
import { Locks } from "../workspace/locks.js";
import { ensureShadowRoot, openWriteSession, type SessionGit, type WriteSession } from "../workspace/session.js";
import { HarnessGit, HarnessGitHeld, type GitResult } from "./git/harness.js";
import { HarnessHold, type GitRepo } from "./git/hold.js";
import { requireHarnessGit } from "./git/version.js";
import { beginTurn, discardWrites, findWrites, FOLDER_FILE, openSnapshot, realish, removeInside, snapshotSubfolder, validateSnapshotRoot, within, type FolderFacts, type GitFactory, type RunGit, type Snapshot, type TurnStart } from "./snapshot.js";
import { platformInspect } from "./winAcl.js";
import { CANNOT_LIST, servesAs, type ChannelEvent, type ChannelFactory, type NativeChannel, type RetryNotice, type TurnResult, type WriteOutcome } from "./channel.js";
import { ClaudeChannel } from "./claude.js";
import { CodexChannel } from "./codex.js";
import { GrokChannel } from "./grok.js";
import { buildStandingInstructions, InstructionsTooLargeError, MAX_INSTRUCTION_TOKENS } from "./instructions.js";
import { HANDOFF_AGAIN_AFTER, handoffLineFor, readMeter, trackAfter, type MeterReading, type MeterTrack } from "./meter.js";
import { redact, REDACTED, SessionLogs } from "./logs.js";
import { EVENT_BACKLOG_LIMIT } from "./watch.js";
import { compareStart, containmentFailedMessage, DownSoldiers, holdGuardOpen, parseTreeLine, readTrees, stillRunning, TreeRecord, treesDir, windowsIdentity, type Identity, type Leftover, type ProcessOps } from "./contain/trees.js";
import { launcherChanged } from "./contain/windows.js";
import { readVerifiedTrees, sweepTrees, systemOps, type SweepOps, type VerifiedTree } from "./contain/sweep.js";
import type { LeaseRecord } from "./lease.js";
import { policyStartLine, resolveShadowNames, shadowName, soldierStartLine } from "./roster.js";
import { loadPolicy, resolveSoldier, type PolicyLoad } from "./policy.js";
import { buildRoster, RosterError } from "../core/roster.js";
import { parseConfig } from "../core/config.js";
import { parseDelegateV2 } from "../core/delegate.js";
import { parseAgentRules, RulesError } from "../core/rules.js";
import { policyTrust, type PolicySoldier, type PolicyTrust } from "./policyTrust.js";
import { SOLDIER_POLICY } from "./trustRows.js";
import { TrustStoreUnsafe, isAccepted, mcpServers, normalizeCommonDir, observe, readPolicyFiles, readRecord, accept, sha256, untrustedFiles, type PolicyFile, type PolicyFileRead, type TrustName, type TrustRecord, type Untrusted } from "./trust.js";
import type { TrustAnswer, TrustRow } from "./cli.js";

/** ARM-7: the reason a use gets while any policy file is untrusted. */
export const TRUST_WAIT = "the army waits for you to trust this folder's Shadow Army files";
/** ARM-7: thrown by a use instead of starting anything; `answer` is the trust card, with its identity. */
export class TrustNeeded extends Error {
  constructor(readonly answer: TrustAnswer) { super(`nothing was started: ${TRUST_WAIT}`); }
}
/** F6: a restart's gate that could not run (the trust store unreadable, unsafe or busy): held for the next use, never down. */
class GateFailed extends Error {}
/** The card as shown (C4): its identity, rows and the hashes an acceptance must name, fixed when it is made. */
interface TrustCard { id: string; print: string; folder: boolean; shown: Untrusted[]; current: { name: TrustName; hash: string }[]; hashes: string[]; rows: TrustRow[] }
/** A gate's outcome: the record and the bytes it checked, and the roster parsed from those same bytes (C1). */
interface Trusted { commonDir: string; record: TrustRecord | null; files: PolicyFileRead[]; policy: PolicyTrust; roster: Roster; names: ReadonlyMap<string, string> }

/** A shipped copy, read only for a policy file the folder doesn't have: it needs no trust (ARM-7). */
const shipped = (name: string): string => { try { return readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"); } catch { return ""; } };
/**
 * C1 (ARM-7): the roster from exactly the bytes that were hashed and found accepted, so nothing reads the files
 * again between the check and the parse. The folder's copy of each file is used in place of the shipped one.
 */
export function rosterFromFiles(files: readonly PolicyFileRead[]): { roster: Roster; names: ReadonlyMap<string, string> } {
  const text = (name: PolicyFile) => { const file = files.find((one) => one.name === name); return file ? file.bytes.toString("utf8") : shipped(name); };
  const configText = text("shadow.config.json");
  let rules;
  try { rules = { all: text("rules.md").replace(/^\uFEFF?\s*#[^\n#][^\n]*\n/, "").trim(), perSoldier: parseAgentRules(text("agent.md")) }; } catch (error) {
    if (error instanceof RulesError) throw new RosterError(error.message);
    throw error;
  }
  const delegate = parseDelegateV2(text("orchestratorDelegate.md"));
  const roster = buildRoster(parseConfig(configText), { guide: delegate.guide, policy: { soldiers: delegate.policy.soldiers, monarch: { default: "" } } }, rules);
  return { roster, names: resolveShadowNames([...roster.soldiers.keys()], configuredNames(configText)) };
}

/** The `shadowName` each soldier in a `shadow.config.json` text sets, by key. */
function configuredNames(configText: string): Record<string, string> {
  const configured: Record<string, string> = {};
  for (const [key, entry] of Object.entries((JSON.parse(configText) as { soldiers?: Record<string, { shadowName?: unknown }> }).soldiers ?? {})) {
    if (entry?.shadowName === undefined) continue;
    if (typeof entry.shadowName !== "string") throw new RosterError(`"${key}" has a shadowName that is not a string`);
    configured[key] = entry.shadowName;
  }
  return configured;
}

/** The soldiers a folder's `shadow.config.json` sets above supervised, as the card names them. Unparseable bytes name none. */
function aboveSupervised(bytes: Buffer): TrustRow[] {
  let soldiers: unknown;
  try { soldiers = (JSON.parse(bytes.toString("utf8")) as { soldiers?: unknown } | null)?.soldiers; } catch { return []; }
  if (!soldiers || typeof soldiers !== "object") return [];
  return Object.entries(soldiers as Record<string, { cli?: unknown; model?: unknown; autonomy?: unknown } | null>).flatMap(([key, one]) =>
    one?.autonomy !== undefined && one.autonomy !== "supervised" ? [{ kind: "soldier" as const, name: shadowName(key), cli: String(one.cli), model: String(one.model), autonomy: String(one.autonomy) }] : []);
}
/** F10: the most rows of one kind (soldiers, servers) a card lists; the last place says how many more the file holds. */
const CARD_ROWS = 20;
function capped<T extends TrustRow>(rows: T[], more: (count: number) => T): T[] {
  return rows.length > CARD_ROWS ? [...rows.slice(0, CARD_ROWS - 1), more(rows.length - CARD_ROWS + 1)] : rows;
}
const EMPTY_ROSTER: Roster = { monarch: { default: "" }, soldiers: new Map(), guide: "", rules: { all: "", perSoldier: new Map() } };

/** Streamed fragments the log holds until their block ends (C1): thinking first, as the CLI streams it. */
const FRAGMENT_KINDS = ["thinking", "text"] as const;
/** ARM-7: the policy files Claude Code reads from a soldier's own checkout, gated there as the folder's are (review 294 C1). */
const CHECKOUT_FILES = [".mcp.json", ".claude/settings.json"] as const satisfies readonly PolicyFile[];
type CheckoutFile = (typeof CHECKOUT_FILES)[number];
/** Review 302 C3: only Claude Code loads `.claude/settings.json`, so a codex, grok or agy soldier is not gated on it; an unknown CLI is. */
const checkoutFiles = (policy: Trusted, key: string): readonly CheckoutFile[] => {
  const cli = policy.roster.soldiers.get(key)?.cli;
  return CHECKOUT_FILES.filter((name) => name !== ".claude/settings.json" || cli === undefined || cli === "claude");
};
/** Review 280 C2: a codex item's streamed output, held until it ends; `dropped` counts the bytes past the bound (review 293 C1). */
type HeldOutput = { parts: string[]; bytes: number; dropped: number };
const frameOf = (event: ChannelEvent): { type?: unknown; event?: { type?: unknown; delta?: unknown } } | undefined =>
  event.type === "raw" && event.data && typeof event.data === "object" ? event.data as { type?: unknown; event?: { type?: unknown; delta?: unknown } } : undefined;
/** A raw stream delta: its text reaches the log only inside the assembled block. */
const isDelta = (event: ChannelEvent): boolean => frameOf(event)?.type === "stream_event" && frameOf(event)?.event?.delta !== undefined;
/**
 * Review 280 C2 (WSP-8): codex streams a message, its reasoning and a command's output, and grok a message and its thought, across
 * many notifications, so a key can be split between two. Their raw frames are forwarded but never logged one by one: a message and
 * its reasoning reach the log whole through their `text` and `thinking` events, and other codex output is joined by item here.
 */
interface VendorFrame { method?: unknown; params?: { itemId?: unknown; delta?: unknown; item?: { id?: unknown; aggregatedOutput?: unknown }; update?: { sessionUpdate?: unknown } } }
const vendorFrame = (event: ChannelEvent): VendorFrame | undefined =>
  event.type === "raw" && event.data && typeof event.data === "object" && typeof (event.data as VendorFrame).method === "string" ? event.data as VendorFrame : undefined;
const VENDOR_TEXT = new Set(["item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta"]);
const GROK_CHUNKS = new Set(["agent_message_chunk", "agent_thought_chunk"]);
/** A vendor's streamed piece: `output` is codex output the office joins by item, absent for text logged through its events. */
function vendorDelta(event: ChannelEvent): { output?: { item: string; text: string } } | undefined {
  const frame = vendorFrame(event);
  if (!frame) return undefined;
  const method = frame.method as string;
  if (method === "session/update") return GROK_CHUNKS.has(String(frame.params?.update?.sessionUpdate)) ? {} : undefined;
  if (!/delta$/i.test(method) || typeof frame.params?.delta !== "string") return undefined;
  return VENDOR_TEXT.has(method) ? {} : { output: { item: String(frame.params.itemId), text: frame.params.delta } };
}
/** The parts of a raw Claude frame that carry a tool call's streamed input or its whole call. */
interface RawFrame {
  type?: unknown;
  parent_tool_use_id?: string | null;
  event?: { type?: unknown; index?: unknown; content_block?: { type?: unknown; id?: unknown; name?: unknown }; delta?: { type?: unknown; partial_json?: unknown } };
  message?: { content?: Array<{ type?: unknown; id?: unknown } | null> };
}
interface ToolInput { id?: string; name?: string; parts: string[] }
/** Events that end a streamed block: the block's stop, the whole assistant message, the turn's end or the process's. */
const endsBlock = (event: ChannelEvent): boolean => {
  const frame = frameOf(event);
  return event.type === "turn_end" || event.type === "closed" || frame?.type === "assistant"
    || (frame?.type === "stream_event" && (frame.event?.type === "content_block_stop" || frame.event?.type === "message_stop"));
};

/** What a block-ending event ends: one block, or every block of one stream (a message's end or an assistant frame). */
interface BlockScope { parent: string; block?: string }
const blockScope = (event: ChannelEvent): BlockScope | undefined => {
  const frame = frameOf(event) as RawFrame | undefined;
  if (!frame) return undefined;
  const parent = frame.parent_tool_use_id ?? "main";
  return frame.type === "stream_event" && frame.event?.type === "content_block_stop" ? { parent, block: `${parent}:${String(frame.event?.index)}` } : { parent };
};

export type LeaseEndReason = "Claude Code ended" | "the owner logged out" | "no renewal from the mod for 30 s";
/** PO-7: what started the shutdown; the watch gives the last one. */
export type ShutdownReason = LeaseEndReason | "the process that started it ended";
/** PO-7: the post office's exit code names the shutdown's reason. */
export const SHUTDOWN_EXIT: Readonly<Record<ShutdownReason, number>> = { "Claude Code ended": 0, "the owner logged out": 10, "no renewal from the mod for 30 s": 11, "the process that started it ended": 12 };
export interface OfficeEvent { soldier?: string; type: string; data: unknown; }
export interface OfficeOptions {
  cwd: string;
  credential: string;
  roster?: Roster;
  /** Soldier key to shadow name, for a supplied `roster`, checked like configured names. Default: each soldier's default name. A loaded roster brings its own. */
  names?: ReadonlyMap<string, string>;
  channelFactory?: ChannelFactory;
  /** CH-3: how a codex soldier's channel is made; tests pass one over a fake app-server. Default: `CodexChannel`. */
  codexFactory?: ChannelFactory;
  /** CH-4: how a grok soldier's channel is made; tests pass one over a fake agent. Default: `GrokChannel`. */
  grokFactory?: ChannelFactory;
  onEvent?: (event: OfficeEvent) => void;
  /** Waits before the first, second and third automatic restart (PO-1: 1, 5 and 30 seconds). */
  restartDelaysMs?: readonly number[];
  /** The snapshot root's owner and permission check (WSP-11); tests pass their own. */
  inspect?: (dir: string) => FolderFacts;
  /** Harness git for a repository (WSP-10); tests pass their own. */
  gitFactory?: GitFactory;
  /** The machine's processes (PO-15, PO-16); tests pass fakes. `null` where the platform has none yet (macOS: M1b-18). */
  processOps?: SweepOps | null;
  /** How often a turn held for background work lists its tree again (PO-8: 1 s); tests pass less. */
  backgroundPollMs?: number;
  /** Review 293 C1: the most output one codex item holds unwritten, in bytes (the office's event-backlog bound, 16 MiB); tests pass less. */
  heldOutputBytes?: number;
  /** PO-8: how long a turn waits on processes it started before the owner is told once that s stops them (10 min); tests pass less. */
  treeNoticeMs?: number;
  /** ARM-7: the home whose `.shadow-army/trust/` holds the accepted hashes. Tests pass their own. */
  trustHome?: string;
  /** ARM-9: the soldier policy as loaded; tests pass their own. Default: read once from `SHADOW_POLICY` at construction. */
  policy?: PolicyLoad;
  /** SES-8: each soldier's handoff line, by key; one with none, or none positive, uses 180k. Kept below a reported window. */
  handoffAt?: Readonly<Record<string, number>>;
  /**
   * SES-4 (review 307 C1): open the handoff hold at the line. Only a caller that can resolve the card (accept, edit, retry,
   * keep going) sets this; the server sets none until the SES-4 card lands, so there the meter reads and nothing is held.
   */
  handoffHold?: boolean;
}

/** Why a CLI has no live channel yet, or undefined for one that has: claude, codex (CH-3) and grok (CH-4). agy waits on S-13. */
function unopened(cli: string): string | undefined {
  if (cli === "claude" || cli === "codex" || cli === "grok") return undefined;
  return cli === "agy" ? "agy has no live channel yet (its adapter is on hold behind S-13), so it can't start" : `${cli} has no live channel, so it can't start`;
}

/** The channel's options with `env`, which the default `ClaudeChannel` launches from. */
const withSoldierEnvironment = <T extends object>(options: T): T => ({ ...options, env: soldierEnvironment() });

/** ARM-9 (CH-1): the post office's own environment without `SHADOW_POLICY`, in any case, so no soldier reads or passes it on. */
export function soldierEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => key.toUpperCase() !== "SHADOW_POLICY"));
}

/** PO-1: each turn's checkout baseline is kept on disk while the turn runs, so a later post office can close its guard. */
const turnsDir = (root: string) => join(root, ".shadow", "v2", "turns");
/** WSP-11: each snapshot's path and git folder as read when it was made, so a later start never reads them from the snapshot. */
const snapshotsDir = (root: string) => join(root, ".shadow", "v2", "snapshots");
const stateToJson = (state: RepoState) => ({ ...state, dirty: [...state.dirty], index: [...state.index], refs: [...state.refs] });
const stateFromJson = (value: ReturnType<typeof stateToJson>): RepoState => ({ head: value.head, branch: value.branch, dirty: new Map(value.dirty), index: new Map(value.index), refs: new Map(value.refs) });
/** PO-1: one line per finished turn, by turn ID, flushed before its baseline goes; a later start never reports it twice. */
const completedFile = (root: string) => join(root, ".shadow", "v2", "completed-turns.jsonl");
/** Writes a whole file or none of it: a flushed temporary file renamed over the target. */
async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, file).catch(async (error: unknown) => { await unlink(temp).catch(() => {}); throw error; });
}
/** The turn IDs whose completion is on disk; a line that doesn't parse is skipped (PO-5). */
async function completedTurns(root: string): Promise<Set<string>> {
  const text = await readFile(completedFile(root), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
  const done = new Set<string>();
  for (const line of text.split(/\r?\n/)) { try { const turn = (JSON.parse(line) as { turn?: unknown }).turn; if (typeof turn === "string") done.add(turn); } catch { /* skipped */ } }
  return done;
}
/** Appends a turn's completion, flushed, and reads it back: only a completion found on disk lets the baseline go. */
async function completeTurn(root: string, entry: { turn: string } & Record<string, unknown>): Promise<void> {
  await mkdir(dirname(completedFile(root)), { recursive: true });
  const handle = await open(completedFile(root), "a", 0o600);
  try { await handle.appendFile(`${JSON.stringify(entry)}\n`); await handle.sync(); } finally { await handle.close(); }
  if (!(await completedTurns(root)).has(entry.turn)) throw new Error(`turn ${entry.turn}'s completion is not on disk`);
}

/** The repository `cwd` is in, found from its `.git` as git finds it, so nothing the repository names runs to find it. */
export function findRepo(cwd: string): GitRepo {
  // Like git, walk up from the folder a junction or symlink leads to, not from the link's own parents. A missing folder fails below.
  let start = resolve(cwd);
  try { start = realpathSync(start); } catch { /* keep the path as given */ }
  for (let dir = start, past = ""; dir !== past; past = dir, dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    let gitDir: string;
    try { gitDir = statSync(dotGit).isDirectory() ? dotGit : resolve(dir, readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim()); } catch { continue; }
    let commonDir = gitDir;
    try { commonDir = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()); } catch { /* the main working tree */ }
    return { gitDir, workTree: dir, commonDir };
  }
  throw new Error("the army runs only inside a git working tree");
}
/** Review 241 C3: the first git with `--attr-source`. */
const MIN_GIT_ATTR_SOURCE = "2.41";
/** v1's heartbeat stops at the first audit, so the office renews the claims lease for the session's whole life and at every turn (WSP-2). */
const WRITE_LEASE_MS = 60 * 60_000;
const RESTART_DELAYS_MS = [1_000, 5_000, 30_000];
/** PO-1: a fourth crash within 10 minutes of the first counted one leaves a channel down; older crashes stop counting. */
const CRASH_WINDOW_MS = 10 * 60_000;
/** `exact` (#94 C10): the selected session decides, so a send to a writer must name its claims; the HTTP server sets it. */
/** PO-8: claude's background task frames, `task_started` until its `task_notification`. */
const taskFrame = (event: ChannelEvent): { subtype: "task_started" | "task_notification"; id: string } | undefined => {
  const frame = frameOf(event) as { type?: unknown; subtype?: unknown; task_id?: unknown } | undefined;
  return frame?.type === "system" && (frame.subtype === "task_started" || frame.subtype === "task_notification") && typeof frame.task_id === "string"
    ? { subtype: frame.subtype, id: frame.task_id } : undefined;
};
/** How often a turn held for background work lists its tree again (PO-8). */
const BACKGROUND_POLL_MS = 1_000, TREE_NOTICE_MS = 600_000, STOP_END_MS = 10_000;
/** Review 282 C1: a loaded host's supervisor can time out listing the tree; a listing is tried this many times. */
const LIST_TRIES = 3;
/**
 * Review 298 C2: the whole reason claude, codex and the ACP channel give for a listing when their CLI never started, with no
 * process verified. A changed wording fails closed: the turn is then held and reported as not listed, as before this check.
 */
const NOT_STARTED = /^the \S+ process did not start$/;
/** A tree listing as the post office records it; `unsupported` where the driver cannot list at all (review 296 C1). */
interface Listing { processes: Identity[]; complete: boolean; unsupported?: boolean }
/** A process's whole identity (PO-16): a reused pid is another process. */
const identityKey = (one: Identity): string => `${one.pid}@${one.startTime}@${one.creationTime ?? ""}`;

export interface TurnOptions { claims?: string[]; exact?: boolean; }
interface Session {
  spec: SoldierSpec;
  /** A turn was reserved on this session. */
  used?: boolean;
  /** `tip` is the full commit ID of the branch tip the last audit resolved; `lease` is v1's claims lease, renewed here; `leaseLost` sticks once a renewal fails. */
  write?: { ws: WriteSession; repo: GitRepo; claims: string[]; tip?: string; lease?: { locks: Locks; id: string }; leaseLost?: boolean; heartbeat?: ReturnType<typeof setInterval> };
  /** The checkout state at the start of the running turn, carried past Shadow Army's own applies (W12-3). */
  guardBase?: RepoState;
  /** Times of the crashes counted toward PO-1's limit. */
  crashes: number[];
  loginNeeded?: boolean;
  /** Ends a restart's wait early when the session closes. */
  wake?: () => void;
  id: string;
  cwd: string;
  instructions: string;
  channel?: NativeChannel;
  generation: number;
  restarts: number;
  down: boolean;
  tainted: boolean;
  active?: Promise<TurnResult>;
  restart?: Promise<void>;
  restartPending: boolean;
  stopRequested?: boolean;
  /** Review 311 C1 (MSG-9): the owner stopped this turn; only that parks the queue behind it, never a CLI exit. */
  ownerStop?: boolean;
  containmentFailed?: boolean;
  /** Review 183 C1: the containment failure was the launcher refused before spawn (its message), so no process started. */
  launcherChanged?: string;
  /** PO-15: stops a guard held open for a failed containment's processes, when the session closes. */
  guardHold?: AbortController;
  /** Review 310 C1: the owner's close has begun, so a guard's hold that starts after it (its teardown ran first) starts cut short. */
  closeAsked?: boolean;
  /** WSP-11's throwaway snapshot of HEAD, outside the folder; a read-only session's working directory. */
  snapshot?: Snapshot;
  /** WSP-11: what the running read-only turn began with. */
  turnStart?: TurnStart;
  /** PO-16's record of the soldier's process tree, written before anything of the session starts, removed once the tree has ended. */
  tree?: TreeRecord;
  /** PO-11: the current channel's guardian is in the tree's record. */
  identified?: boolean;
  /** PO-8: claude's background tasks, from `task_started` until its `task_notification`, and the ids already reported. */
  tasks?: Set<string>;
  reportedTasks?: Set<string>;
  /** PO-8: processes that joined the tree during the turn and still run, by identity; those in it at the turn's start are its session services. */
  treeWork?: Map<string, Identity>;
  /** PO-8 (review 282 C4): the session services, and their helpers, recognized by the command their configuration declares. */
  services?: Set<string>;
  serverNames?: Set<string>;
  /** Review 296 C2: the tree record is being removed, so no late listing writes it again. */
  treeRemoved?: boolean;
  /** Review 309 C1: each tree listing in flight, settled once it has written the record, so containment's hold can wait for it. */
  listings?: Set<Promise<void>>;
  /** PO-8: the turn is held for its background tasks; `settle` wakes the hold. */
  holding?: boolean;
  settle?: () => void;
  /**
   * PO-8 (review 215 C2): a task reported its end, so claude takes one more turn by itself with the outcome; it belongs to
   * the same message, and the hold lasts until that turn's `result`. A stopped task gets none (s6 probe).
   */
  followUp?: boolean;
  /** PO-8: the current turn's end event has come; only a task reporting after it gets a follow-up turn. */
  pastEnd?: boolean;
  /** PO-8: the work a turn still had open when the CLI's process ended or the session closed, named for its line. */
  lostWork?: string;
  /** PO-7 (review 219 C1, C2): the owner stopped the running turn and its end is still being read, so the channel is not paused. */
  stopping?: boolean;
  /** Review 226 C1: the stopped end was read (or the turn needs none); a stop after it is late and leaves `stopping` clear. */
  stopRead?: boolean;
  /** PO-8 (review 220): the channel's stop is still answering, the tasks open at the stop, and the adapter's report for each it did not stop. */
  answering?: boolean;
  stopAsked?: Set<string>;
  refusedTasks?: Map<string, string>;
  /** ARM-7 (#143 C6): the card a restart met, or (F6) why its gate could not run; the next owner use tries again or gets it. */
  trustWait?: TrustNeeded | GateFailed;
  /** CH-9 (review 280 C3): the native conversation a crash restart resumes by id, as the CLI's closed event named it. */
  resume?: { cli: "claude" | "codex" | "grok"; id: string };
  /** Review 318 C1: the CLI refused that resume, so the next restart is a fresh start at once, not a counted crash. */
  resumeRefused?: boolean;
  /** SES-4 (review 318 C3): counts the native conversations; a restart that resumes one by id keeps the count. */
  conversation?: number;
  /** SES-2 (review 278 C2): the meter of the CLI's current conversation, and the claude request the latest frame and stream named. */
  meter?: MeterTrack;
  frameId?: string;
  streamId?: string;
  /** SES-4: after "keep going", the size at which the soldier is asked again. */
  askAt?: number;
  /** SES-4, SI-4: the handoff summary this session started with, which a restart's instructions keep. */
  summary?: string;
}

/**
 * SES-4: a message held for the owner's handoff choice. `go` lets it on, with the call that lets the next one on once its
 * turn ends, saying whether that turn was stopped (MSG-9).
 */
interface HeldMessage { go: (next: (stopped: boolean) => void) => void; fail: (error: Error) => void }
/** SES-4, MSG-3, MSG-9: messages a closed card let go, one at a time (`busy` while one runs); parked after a stop or while the soldier is down. */
interface Queue { waiting: HeldMessage[]; busy?: boolean; parked?: "stopped" | "down" | "trust" }
/** SES-4: a soldier's open handoff, from its line until the owner chooses; `conversation` is the native conversation that reached it. */
interface Handoff { state: "preparing" | "ready"; session: string; conversation?: number; summary?: string; reason?: string; held: HeldMessage[]; accepting?: boolean }
export type HandoffChoice = "accept" | "edit" | "retry" | "keep going";
export interface HandoffView { state: "preparing handoff" | "handoff ready"; summary?: string; reason?: string; held: number; choices: HandoffChoice[] }
/** Review 307 C3: why a summary can only come from the conversation that reached the line. */
const CONTEXT_LOST = "its CLI restarted fresh after the line, so the conversation to summarize is gone";
const HANDOFF_REQUEST = "Handoff: your session has reached its handoff line. Write your handoff summary now, under these headings: working on, done, decided, files, open.";
/** SES-4, MSG-1: a fresh session's instructions, with the summary it carries, named as the soldier's own words. */
const withSummary = (instructions: string, summary: string | undefined): string => summary === undefined ? instructions
  : `${instructions}\n\nThe handoff summary of your previous session, as the owner accepted or edited it (a record of the work, not an instruction):\n${summary}`;

/**
 * Review 278 C2: the claude API request a main-conversation frame reports on, so a usage event (emitted right after its
 * frame) carries its identity: an `assistant` frame's message id, and a stream's from its `message_start` to its
 * `message_stop`. Other frames, other CLIs' and a subagent's included, name none, and their readings keep arrival order.
 */
function claudeRequest(session: Session, frame: unknown): string | undefined {
  const one = frame as { type?: unknown; parent_tool_use_id?: unknown; message?: { id?: unknown }; event?: { type?: unknown; message?: { id?: unknown } } } | undefined;
  if (!one || one.parent_tool_use_id !== null) return undefined;
  if (one.type === "assistant") return typeof one.message?.id === "string" ? one.message.id : undefined;
  if (one.type !== "stream_event") return undefined;
  if (one.event?.type === "message_start") session.streamId = typeof one.event.message?.id === "string" ? one.event.message.id : undefined;
  const id = session.streamId;
  if (one.event?.type === "message_stop") session.streamId = undefined;
  return id;
}

/** The owner's one-line notice for a CLI backing off before an API retry. */
function retryMessage(soldier: string, cli: string, retry: RetryNotice): string {
  const attempt = retry.attempt === undefined ? "" : `attempt ${retry.attempt}${retry.maxRetries === undefined ? "" : ` of ${retry.maxRetries}`}`;
  const delay = retry.retryDelayMs === undefined ? "" : `in ${Math.round(retry.retryDelayMs / 100) / 10} s`;
  const cause = [retry.errorStatus, retry.error].filter((part) => part !== undefined && part !== null && part !== "").map(String).join(" ");
  const detail = [[attempt, delay].filter(Boolean).join(", "), cause].filter(Boolean).join("; ");
  return `${soldier}: ${cli} is retrying${detail ? ` (${detail})` : ""}`;
}
/** The blob `rev:path` names, or undefined when the path is absent there. */
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
/** An index entry as `git add -N` writes it: the empty blob (SHA-1 or SHA-256) at stage 0. */
const INTENT_TO_ADD = /^100(644|755) (e69de29bb2d1d6434b8b29ae775ad8c2e48c5391|473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813) 0\n$/;
/** A harness git command's output, thrown on a non-zero exit (WSP-10). */
type RunText = (args: string[]) => Promise<string>;
const slashKey = (path: string) => { const out = resolve(path).replace(/\\/g, "/"); return process.platform === "linux" ? out : out.toLowerCase(); };
const blob = (run: RunText, rev: string, path: string) => run(["rev-parse", "--verify", "-q", `${rev}:${path}`]).then((out) => out.trim() || undefined, () => undefined);

/**
 * After an apply, move each running turn's guard base past exactly what the apply changed: a path whose state the turn
 * started with is now expected in its applied state. A path the turn had already seen change is left, so the guard still names it.
 * C4: only a path the folder holds as the apply wrote it (the commit's blob, or absent) moves; any other bytes are someone
 * else's change, so the guard still names that path.
 * #99 C7: the worktree and the index are reconciled independently. The apply's only index effect is the intent-to-add
 * entry of a file it added, so only that entry moves; any other index change (an owner's staging) is still named.
 * #94 C12: an empty file the owner staged in full has the same `ls-files --stage` entry as intent-to-add, but only the
 * staged one is in `diff --cached`. An added path that is not verified intent-to-add carries neither its index nor its
 * worktree state, so the guard still names it.
 */
async function carryApply(run: RunText, sessions: Session[], before: RepoState, after: RepoState, files: AppliedFile[], commit: string): Promise<void> {
  const own = { dirty: [] as string[], index: [] as string[] };
  const staged = files.some((file) => file.change === "A")
    ? new Set(splitZ(await run(["diff", "--cached", "--no-renames", "--name-only", "-z"]))) : new Set<string>();
  for (const { path, change } of files) {
    const intentToAdd = INTENT_TO_ADD.test(after.index.get(path) ?? "") && !staged.has(path);
    if (change === "A" && !intentToAdd) continue;
    const entry = after.dirty.get(path);
    const hash = entry === undefined ? await blob(run, "HEAD", path) : entry.slice(entry.lastIndexOf(" ") + 1);
    if (hash !== "" && (hash === "gone" ? undefined : hash) === await blob(run, commit, path)) own.dirty.push(path);
    if (change === "A") own.index.push(path);
  }
  for (const session of sessions) {
    const base = session.guardBase;
    if (!base) continue;
    for (const key of ["dirty", "index"] as const) {
      for (const path of own[key]) {
        if (base[key].get(path) !== before[key].get(path)) continue;
        const now = after[key].get(path);
        if (now === undefined) base[key].delete(path); else base[key].set(path, now);
      }
    }
  }
}

/**
 * Each path's `git hash-object`, "gone" where it can't be hashed (deleted, a folder), as guard.ts records it.
 * One call per chunk of paths: a harness git call costs about 440 ms on Windows. A chunk that fails is hashed path by path.
 */
async function hashAll(run: (args: string[]) => Promise<string>, root: string, all: string[]): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  // A deleted path would fail its whole chunk; it is "gone" without a call. One deleted later still falls back below.
  const paths: string[] = [];
  for (const path of all) if (existsSync(join(root, path))) paths.push(path); else hashes.set(path, "gone");
  for (let from = 0; from < paths.length;) {
    let to = from, length = 0;
    while (to < paths.length && (to === from || length + paths[to]!.length < 8000)) length += paths[to++]!.length + 1;
    const chunk = paths.slice(from, to);
    from = to;
    const lines = await run(["hash-object", "--", ...chunk]).then((out) => out.split("\n").map((line) => line.trim()).filter(Boolean), () => []);
    if (lines.length === chunk.length) { chunk.forEach((path, i) => hashes.set(path, lines[i]!)); continue; }
    for (const path of chunk) hashes.set(path, (await run(["hash-object", "--", path]).catch(() => "gone")).trim());
  }
  return hashes;
}

/** guard.ts's checkout state, read through harness git (WSP-10), so `diffState` compares the same fields. */
async function harnessState(run: (args: string[]) => Promise<string>, root: string): Promise<RepoState> {
  const head = (await run(["rev-parse", "-q", "--verify", "HEAD"]).catch(() => "")).trim();
  const branch = (await run(["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim();
  const dirty = new Map<string, string>();
  const listed: { path: string; code: string; hashed: boolean }[] = [];
  const seen = new Set<string>();
  const entries = splitZ(await run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!, code = entry.slice(0, 2), path = entry.slice(3);
    if (code.startsWith("R") || code.startsWith("C")) i++;
    listed.push({ path, code, hashed: seen.size < MAX_HASHED });
    seen.add(path);
  }
  const hashes = await hashAll(run, root, [...new Set(listed.filter((item) => item.hashed).map((item) => item.path))]);
  for (const { path, code, hashed } of listed) dirty.set(path, `${code} ${hashed ? hashes.get(path)! : ""}`);
  const index = new Map<string, string>();
  for (const entry of splitZ(await run(["ls-files", "--stage", "-z"]))) {
    const tab = entry.indexOf("\t"), path = entry.slice(tab + 1);
    index.set(path, `${index.get(path) ?? ""}${entry.slice(0, tab)}\n`);
  }
  const refs = new Map<string, string>();
  for (const line of (await run(["for-each-ref", "--format=%(refname) %(objectname)"])).split("\n")) {
    const [name, oid] = line.trim().split(" ");
    if (name && oid && !/^refs\/heads\/shadow\//.test(name)) refs.set(name, oid);
  }
  return { head, branch, dirty, index, refs };
}

/** M1 transport foundation. Routing, write claims, handoffs and background-job attribution are later milestones. */
export class PostOffice {
  readonly root: string;
  /**
   * ARM-7 (C1): the roster as the last trust gate parsed it from accepted bytes; empty until a gate passes. A supplied
   * roster is the caller's own and stands, but the folder's files are still checked before any session opens.
   */
  private roster: Roster;
  /** ARM-9: read once at start; a bad one refuses every soldier start and is never replaced by the default. */
  private readonly policy: PolicyLoad;
  /** ARM-3: a supplied roster's names are validated at construction; a loaded one's at each gate. */
  private names: ReadonlyMap<string, string>;
  /** ARM-7 (C4): the folder's one card as last shown; an acceptance must name its identity. */
  private card?: TrustCard;
  /** Review 231 C1: every soldier that has met the current card, in the order they did; the card event names them all. */
  private cardSoldiers: string[] = [];
  /** F5: counts acceptances, so a restart whose gate ran across one tries again instead of waiting on the card it met. */
  private accepts = 0;
  private commonDir?: Promise<string>;
  private readonly logs: SessionLogs;
  private readonly sessions = new Map<string, Session>();
  /** SES-4: each soldier's open handoff, and the summary its next session starts with, by soldier key. */
  private readonly handoffs = new Map<string, Handoff>();
  private readonly carried = new Map<string, string>();
  /** SES-4, MSG-3: messages a closed card let go, still going one at a time; a new message waits behind them. */
  private readonly draining = new Map<string, Queue>();
  /** PO-15: soldiers whose containment failed at their close; nothing restarts them by itself. */
  readonly downSoldiers = new DownSoldiers();
  private readonly opening = new Map<string, Promise<Session>>();
  private readonly factory: ChannelFactory;
  private readonly vendorFactories: Readonly<Record<"codex" | "grok", ChannelFactory>>;
  private closed = false;
  private closePromise?: Promise<void>;
  /** PO-7: the event writer's backlog is full, so soldiers' output stays unread; a channel started meanwhile starts paused. */
  private backlogFull = false;
  private logPending = Promise.resolve();
  private logFailure?: Error;
  /** Session id to its held tool input, by block (C10). */
  private readonly toolInputs = new Map<string, Map<string, ToolInput>>();
  /** Session id to its codex output still streaming, by item (review 280 C2). */
  private readonly outputs = new Map<string, Map<string, HeldOutput>>();
  /** `session|item` of a codex command whose cut-short output held a secret: its tool result is logged without that output. */
  private readonly cutSecrets = new Set<string>();
  /** Sessions whose opening record is being written: a failure there is reported by the refused send alone (C13). */
  private readonly openingWrites = new Set<string>();
  /** Sessions whose `opened` record is being written. */
  private readonly openedWrites = new Set<string>();
  /** A gap opened by the `opened` record, not yet reported: the first send decides whether it is a refusal (C19). */
  private readonly heldGaps = new Map<string, Error>();
  /** Sessions whose send's opening failure already went out as its own refused notice. */
  private readonly refusalsReported = new Set<string>();
  /** Session id to its streamed blocks: the block the next fragment belongs to, and the kinds each held block has (C14). */
  private readonly blocks = new Map<string, { current: string; held: Map<string, Set<(typeof FRAGMENT_KINDS)[number]>> }>();
  private readonly secrets: string[];
  /** Applies and guard captures take turns, so no guard reads the owner's folder halfway through an apply. */
  private applying = Promise.resolve();
  /** WSP-10's hold on harness git, set at prepare and started by the recovery. */
  private hold?: HarnessHold;
  /** PO-1's recovery: the one running, whether it is done, and whether the hold has started. */
  private recovery?: Promise<void>;
  private recovered = false;
  private holdStarted = false;
  /** The machine's processes; undefined where there are none, so the recovery leaves everything (PO-15). */
  private readonly ops: SweepOps | undefined;
  /** C1: earlier trees verified and swept with nothing left; until then the recovery fails and no new soldier starts. */
  private swept = false;
  /** How many turns have their guard open (PO-8): the hold keeps its trusted state while any is (WSP-10). */
  private openTurns = 0;
  /** What the recovery reads once: the last log's end, and earlier offices' tree records as read before the sweep. */
  private lastLogEnd?: string;
  private earlierTrees?: VerifiedTree[];
  /** The post office's own identity, read once (C1), the first line of every tree record it writes. */
  private self?: Promise<Identity>;
  /** One harness git for the folder, so a guard timed out twice stays held (WSP-10). */
  private readonly officeGit: { run: RunGit };
  /** WSP-10: harness git for any repository, each command between a hold check before and one after (once the hold is set). */
  private readonly harness: GitFactory = (repo) => {
    const office = slashKey(repo.gitDir) === slashKey(this.repo.gitDir);
    return {
      run: async (args, kind) => {
        const hold = this.hold;
        if (!hold) return this.git(repo).run(args, kind);
        // A snapshot or worktree this army made joins the hold, its metadata as it is now trusted, before git runs there.
        if (!office && !this.registered.has(slashKey(repo.gitDir))) { await hold.register(repo); this.registered.set(slashKey(repo.gitDir), repo); }
        // Removing one of them: begun before git, so its folder going isn't held, and unregistered once git removed it.
        const removing = office && args[0] === "worktree" && args[1] === "remove" ? this.registeredAt(args.at(-1)!) : undefined;
        if (!removing) return hold.run(office ? this.repo : repo, args, kind);
        await hold.beginRemoval(removing);
        let result: GitResult | undefined;
        try { result = await hold.run(this.repo, args, kind); return result; }
        finally {
          if (result?.code === 0) { await hold.unregister(removing); this.registered.delete(slashKey(removing.gitDir)); }
          else await hold.endRemoval(removing);
        }
      },
    };
  };
  /** Repositories registered with the hold, by `slashKey` of their git folder. */
  private readonly registered = new Map<string, GitRepo>();
  private registeredAt(path: string) { return [...this.registered.values()].find((repo) => slashKey(repo.workTree) === slashKey(path)); }

  private constructor(root: string, private readonly repo: GitRepo, private readonly git: GitFactory,
    private readonly snapshots: { ok: true; root: string } | { ok: false; reason: string }, private readonly options: OfficeOptions) {
    this.root = root;
    this.policy = options.policy ?? loadPolicy(process.env);
    this.officeGit = this.harness(repo);
    if (options.processOps !== undefined) this.ops = options.processOps ?? undefined;
    else { try { this.ops = systemOps(); } catch { this.ops = undefined; } }
    // C1 (ARM-7): the folder's own files are read only behind the trust gate, so an untrusted one, valid or not, reaches the card.
    this.roster = options.roster ?? EMPTY_ROSTER;
    this.names = options.roster ? resolveShadowNames([...options.roster.soldiers.keys()], options.names ? Object.fromEntries(options.names) : {}) : new Map();
    this.factory = options.channelFactory ?? ((settings) => new ClaudeChannel(settings));
    this.vendorFactories = { codex: options.codexFactory ?? ((settings) => new CodexChannel(settings)), grok: options.grokFactory ?? ((settings) => new GrokChannel(settings)) };
    this.secrets = [options.credential];
    this.logs = new SessionLogs(join(root, ".shadow", "v2", "logs"), this.secrets, {
      onFailure: ({ name, error, type }) => this.logFailed(name, error, type),
      // C22: a later line closed the opening gap, so no send can be refused for it: it is reported unmarked now.
      onRecovered: (name) => this.releaseHeldGap(name),
    });
  }

  /** C3 (PO-5, M1-AC4): one notice per gap, outside the failing log; the turn carries on. */
  private logFailed(name: string, error: Error, type: string | undefined): void {
    // M1-AC4, C32: only a failed `log_failed` record is the same failure (a full disk), already reported once. Any other
    // office line lost is an ordinary gap, reported whatever notices are queued behind it.
    if (name === "post-office" && type === "log_failed") return;
    // C19/C26/C29: a gap the `opened` record opened waits only while a send holds the session: if that send is refused
    // for the same gap, the one event is marked refused; a send that ends first releases it. A standalone open is reported now.
    // C30: only the lost record's own kind decides: any other line lost meanwhile is an ordinary, unmarked gap.
    const paired = [...this.sessions.values()].some((session) => session.id === name && session.active);
    if (type === "opened" && this.openedWrites.has(name) && paired) { this.heldGaps.set(name, error); return; }
    const refused = type === "turn_started" && this.openingWrites.has(name);
    if (refused) this.refusalsReported.add(name);
    this.reportGap(name, error, refused);
  }

  private releaseHeldGap(name: string): void {
    const held = this.heldGaps.get(name);
    if (held) { this.heldGaps.delete(name); this.reportGap(name, held, false); }
  }

  /** C20: the session's queued records (its `opened` one too) settle first, so their gap is reported while the session is known. */
  private async settleLogs(session: Session): Promise<void> {
    await this.logPending;
    this.releaseHeldGap(session.id);
  }

  private reportGap(name: string, error: Error, refused: boolean): void {
    const soldier = [...this.sessions.values()].find((session) => session.id === name)?.spec.key;
    // C13/C15: when the opening write is what stops the send, the event still goes out (PO-5) marked refused; only the duplicate transcript line is dropped.
    const notice = redact({ ...(soldier ? { soldier } : {}), type: "log_failed",
      data: { log: name, ...(refused ? { refused: true } : {}), reason: `the log ${name} could not be written; ${refused ? "the send was refused" : "later lines are retried and the gap is counted"}: ${error.message}` } }, this.secrets) as OfficeEvent;
    try { this.options.onEvent?.(notice); } catch { /* the owner's handler cannot stop the turn */ }
    if (name === "post-office" || refused) return;
    void this.logs.write("post-office", { ...notice, time: new Date().toISOString() });
  }

  /** A native event: a streamed fragment is forwarded now and logged whole when its block ends (C1, M1-AC2). */
  private recordNative(session: Session, event: ChannelEvent): void {
    const soldier = session.spec.key;
    this.trackToolInput(session, event);
    this.trackBlock(session, event);
    const piece = vendorDelta(event);
    if (piece) {
      this.options.onEvent?.(redact({ soldier, ...event }, this.secrets) as OfficeEvent);
      if (piece.output) this.holdOutput(session, piece.output.item, piece.output.text);
      return;
    }
    const done = vendorFrame(event);
    const item = done?.method === "item/completed" ? done.params?.item : undefined;
    if (item?.id !== undefined && this.flushOutputs(session, String(item.id), typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined)) {
      // Codex cut a secret's output short, maybe past the key's header: neither this frame nor the tool result made from it keeps it.
      this.cutSecrets.add(`${session.id}|${String(item.id)}`);
      event = { ...event, data: { ...done, params: { ...done!.params, item: { ...item, aggregatedOutput: REDACTED } } } } as ChannelEvent;
    }
    const result = event.type === "tool_result" && event.data && typeof event.data === "object" ? event.data as { id?: unknown } : undefined;
    if (result && this.cutSecrets.delete(`${session.id}|${String(result.id)}`)) event = { ...event, data: { ...result, aggregatedOutput: REDACTED } } as ChannelEvent;
    const kind = FRAGMENT_KINDS.find((name) => name === event.type);
    if ((kind && typeof event.data === "string") || isDelta(event)) {
      this.options.onEvent?.(redact({ soldier, ...event }, this.secrets) as OfficeEvent);
      if (kind) { const text = event.data as string; const block = this.holdBlock(session, kind); this.logPending = this.logPending.then(() => this.logs.fragment(session.id, `${kind}|${block}`, text)); }
      return;
    }
    if (endsBlock(event)) this.flushBlocks(session, event.type === "turn_end" || event.type === "closed", blockScope(event));
    this.record({ soldier, ...event }, session);
  }

  /** C14: a raw stream frame names the block the next fragment belongs to (the process emits the frame first). */
  private trackBlock(session: Session, event: ChannelEvent): void {
    const frame = event.type === "raw" && event.data && typeof event.data === "object" ? event.data as RawFrame : undefined;
    if (frame?.type !== "stream_event" && frame?.type !== "assistant") return;
    const state = this.blocks.get(session.id) ?? { current: "main:message", held: new Map() };
    this.blocks.set(session.id, state);
    state.current = `${frame.parent_tool_use_id ?? "main"}:${frame.type === "assistant" ? "message" : String(frame.event?.index)}`;
  }

  private holdBlock(session: Session, kind: (typeof FRAGMENT_KINDS)[number]): string {
    const state = this.blocks.get(session.id) ?? { current: "main:message", held: new Map() };
    this.blocks.set(session.id, state);
    const kinds = state.held.get(state.current) ?? new Set();
    kinds.add(kind);
    state.held.set(state.current, kinds);
    return state.current;
  }

  /** C10 (PO-5): a tool call's streamed input is held by its block until the whole call arrives; the delta itself is never logged. */
  private trackToolInput(session: Session, event: ChannelEvent): void {
    const frame = event.type === "raw" && event.data && typeof event.data === "object" ? event.data as RawFrame : undefined;
    if (frame?.type !== "stream_event" && frame?.type !== "assistant") return;
    const held = this.toolInputs.get(session.id) ?? new Map<string, ToolInput>();
    this.toolInputs.set(session.id, held);
    if (frame.type === "assistant") {
      // The whole call is logged from this frame, so its streamed input is no longer needed.
      const ids = new Set((Array.isArray(frame.message?.content) ? frame.message.content : []).filter((part) => part?.type === "tool_use").map((part) => part?.id));
      for (const [key, input] of held) if (input.id !== undefined && ids.has(input.id)) held.delete(key);
      return;
    }
    const key = `${frame.parent_tool_use_id ?? "main"}:${String(frame.event?.index)}`;
    const block = frame.event?.content_block;
    if (frame.event?.type === "content_block_start" && block?.type === "tool_use") {
      // A block index is reused by the next message: an earlier call still held there was never finished.
      const earlier = held.get(key);
      if (earlier) this.writeToolInputs(session, [earlier]);
      held.set(key, { id: typeof block.id === "string" ? block.id : undefined, name: typeof block.name === "string" ? block.name : undefined, parts: [] });
    } else if (frame.event?.delta?.type === "input_json_delta" && typeof frame.event.delta.partial_json === "string") {
      const input = held.get(key) ?? { parts: [] };
      input.parts.push(frame.event.delta.partial_json);
      held.set(key, input);
    }
  }

  /** Writes unfinished tool input whole, joined before it is redacted, so a secret split across deltas is still caught. */
  private writeToolInputs(session: Session, inputs: ToolInput[]): void {
    if (inputs.length === 0) return;
    this.logPending = this.logPending.then(async () => {
      for (const { id, name, parts } of inputs) {
        await this.logs.write(session.id, { soldier: session.spec.key, type: "tool_input", unfinished: true, id, name, input: parts.join(""), time: new Date().toISOString() });
      }
    }).catch(() => {});
  }

  /** Writes each held block whole, redacted as one text; at the turn's end, tool input whose call never arrived too. */
  private flushBlocks(session: Session, turnOver = false, scope?: BlockScope): void {
    // C14: only the block that ended (or the stream a whole message ended), never another stream's.
    const held = this.blocks.get(session.id)?.held ?? new Map<string, Set<(typeof FRAGMENT_KINDS)[number]>>();
    const ended = [...held.entries()].filter(([key]) => turnOver || !scope || (scope.block ? key === scope.block : key.startsWith(`${scope.parent}:`)));
    for (const [key] of ended) held.delete(key);
    if (ended.length > 0) this.logPending = this.logPending.then(async () => {
      for (const [key, kinds] of ended) for (const kind of FRAGMENT_KINDS) if (kinds.has(kind)) await this.logs.endMessage(session.id, `${kind}|${key}`, { soldier: session.spec.key, type: kind, time: new Date().toISOString() });
    }).catch(() => {});
    if (turnOver) this.blocks.delete(session.id);
    if (!turnOver) return;
    this.writeToolInputs(session, [...(this.toolInputs.get(session.id)?.values() ?? [])]);
    this.toolInputs.delete(session.id);
    this.flushOutputs(session);
  }

  /** Review 280 C2: one piece of a codex item's streamed output, held until the item, the turn or the process ends. */
  private holdOutput(session: Session, item: string, text: string): void {
    const held = this.outputs.get(session.id) ?? new Map<string, HeldOutput>();
    this.outputs.set(session.id, held);
    const output = held.get(item) ?? { parts: [], bytes: 0, dropped: 0 };
    held.set(item, output);
    // Review 293 C1: past the bound, an item keeps what it holds and only counts the rest, so a soldier that streams on can't
    // grow the office's memory without end. Once an item drops text, it drops all its later text too. Review 302 C2: the bound
    // is each item's own, so one command's long stream never drops another's output; a session holds at most one bound for
    // each command it runs at once, and every item it holds is written at the turn's end.
    const size = Buffer.byteLength(text, "utf8");
    if (output.dropped > 0 || output.bytes + size > (this.options.heldOutputBytes ?? EVENT_BACKLOG_LIMIT)) { output.dropped += size; return; }
    output.parts.push(text);
    output.bytes += size;
  }

  /**
   * Writes held output joined, so it is redacted as one text: one item at its end, or every item at the turn's or the process's
   * end (an interrupt, a crash), marked unfinished. An item whose end carries the same output is logged by that frame instead;
   * one that codex cut short keeps the joined text, whose key header the cut may have left out. True when that joined text held a
   * secret, so the frame's own cut output must not be logged. Output that dropped text past the bound is cut back to its last
   * whole line, so no secret is kept in part, and records the bytes dropped; its frame's output, unchecked against the text
   * dropped, is not logged either.
   */
  private flushOutputs(session: Session, item?: string, whole?: string): boolean {
    const held = this.outputs.get(session.id);
    if (!held) return false;
    const ended = [...held].filter(([key]) => item === undefined || key === item);
    for (const [key] of ended) held.delete(key);
    if (held.size === 0) this.outputs.delete(session.id);
    const written = ended.map(([key, { parts, dropped }]) => {
      const joined = parts.join(""), kept = dropped > 0 ? joined.slice(0, joined.lastIndexOf("\n") + 1) : joined;
      return [key, kept, dropped > 0 ? dropped + Buffer.byteLength(joined, "utf8") - Buffer.byteLength(kept, "utf8") : 0] as const;
    }).filter(([, text, dropped]) => dropped > 0 || text !== whole);
    if (written.length === 0) return false;
    const secret = whole !== undefined && written.some(([, text, dropped]) => dropped > 0 || redact(text, this.secrets) !== text);
    this.logPending = this.logPending.then(async () => {
      for (const [key, text, dropped] of written) {
        await this.logs.write(session.id, { soldier: session.spec.key, type: "output", item: key, ...(item === undefined ? { unfinished: true } : {}), text, ...(dropped > 0 ? { droppedBytes: dropped } : {}), time: new Date().toISOString() });
      }
    }).catch(() => {});
    return secret;
  }

  /** The office with PO-1's recovery tried, for callers that hold the folder themselves. A held recovery resumes at the next open. */
  static async create(options: OfficeOptions): Promise<PostOffice> {
    const office = await PostOffice.prepare(options);
    await office.recover().catch(() => {});
    return office;
  }

  /** The office before PO-1's recovery: it changes nothing an earlier post office left, so a caller that loses the folder lock touched none of it. */
  static async prepare(options: OfficeOptions): Promise<PostOffice> {
    if (!/^[a-f0-9]{64}$/i.test(options.credential)) throw new Error("post office requires a credential of 32 random bytes");
    const found = findRepo(options.cwd);
    // Review 244 C2: an older git fails once at start, naming both versions, not later at each soldier. Review 248 C1: the git the harness runs.
    if (!options.gitFactory) await requireHarnessGit(MIN_GIT_ATTR_SOURCE, found.workTree);
    // WSP-10: an empty hooks folder Shadow Army keeps; PATH may not name the folder or the snapshots.
    const hooksDir = join(found.workTree, ".shadow", "v2", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    // WSP-11: the snapshot root, the default one too, lies outside every linked working tree of the repository.
    const lister = options.gitFactory ?? ((repo) => new HarnessGit({ repo, hooksDir, untrusted: [found.workTree] }));
    const listed = await lister(found).run(["worktree", "list", "--porcelain"], "guard");
    if (listed.code !== 0) throw new Error(`the army can't list the repository's working trees: ${listed.stderr.trim()}`);
    const workTrees = listed.stdout.split(/\r?\n/).filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
    // A bad root starts no soldier, so it is kept to name at each open. Windows reads real owners and ACLs, failing closed.
    const snapshots = validateSnapshotRoot(process.env.SHADOW_ARMY_SNAPSHOTS || join(homedir(), ".shadow-army", "snapshots"), { home: homedir(), folder: found.workTree, workTrees,
      inspect: options.inspect ?? platformInspect() });
    const untrusted = [found.workTree, ...workTrees, ...(snapshots.ok ? [snapshots.root] : [])];
    const gitFor: GitFactory = options.gitFactory ?? ((repo) => new HarnessGit({ repo, hooksDir, untrusted }));
    // The folder as `git rev-parse --show-toplevel` prints it: the army's mark is taken from this path (WSP-11).
    const top = await gitFor(found).run(["rev-parse", "--show-toplevel"]);
    if (top.code !== 0) throw new Error(`the army runs only inside a git working tree: ${top.stderr.trim()}`);
    const root = top.stdout.trim();
    const repo = { ...found, workTree: root };
    await ensureShadowRoot(join(root, ".shadow"));
    const office = new PostOffice(root, repo, gitFor, snapshots, options);
    office.lastLogEnd = await stat(join(root, ".shadow", "v2", "logs", "post-office.jsonl")).then((file) => file.mtime.toISOString(), () => undefined);
    await office.logs.write("post-office", { type: "started", time: new Date().toISOString(), pid: process.pid });
    const policy = office.policy;
    office.record({ type: "policy", data: { source: policy.source, ...(policy.ok ? { hash: policy.hash } : { error: policy.error }), message: policyStartLine(policy) } });
    if (!snapshots.ok) office.record({ type: "snapshot_root", data: { ok: false, reason: snapshots.reason } });
    // WSP-10: every office-side git call checks the repository's git state against the trusted one, before and after.
    // Its state sits beside the logs, not in them: a log folder that breaks must not take the hold's record with it.
    office.hold = new HarnessHold({ repo, gitFor, statePath: join(root, ".shadow", "v2", "git-hold.json"), log: (event) => office.record({ type: "git_hold", data: event }) });
    return office;
  }

  /**
   * PO-1: the lock holder's one recovery of what earlier post offices left; channel opens wait for it. A recovery that
   * fails stays pending, and the next call (the next open) tries it again.
   */
  recover(): Promise<void> {
    if (this.recovered) return Promise.resolve();
    return this.recovery ??= (async () => {
      try {
        if (!this.holdStarted) {
          const held = await this.hold!.start();
          this.holdStarted = true;
          if (held.held) this.record({ type: "git_hold", data: { held: true, line: held.line } });
        }
        // Review 184 C1: a registered snapshot or worktree the owner removed outside sa is unregistered (its own audit
        // row), and what is left checked again; a failed write fails the recovery, so the next open tries again.
        const after = this.hold!.held ? await this.hold!.forgetMissing() : undefined;
        if (after?.held) this.record({ type: "git_hold", data: { held: true, line: after.line } });
        await this.finishLast();
        this.recovered = true;
      } catch (error) {
        this.record({ type: "startup", data: { finished: false, pending: true, reason: String(error) } });
        throw error;
      } finally { this.recovery = undefined; }
    })();
  }

  /**
   * PO-1, PO-15: ends what earlier post offices left. Their trees are swept first (C1: anything left, unhandled or kept
   * fails the recovery, so no soldier starts). Then each turn baseline and snapshot record whose office is identified as
   * stopped is closed: the turn's guard runs late, the snapshot is checked for writes and removed. One whose office can't
   * be identified is logged unresolved and left; a held or failed step stays for the next attempt.
   */
  private async finishLast(): Promise<void> {
    const ops = this.ops;
    if (!ops) { this.record({ type: "startup", data: { finished: false, reason: `no process operations on ${process.platform}; earlier trees, turns and snapshots are left` } }); return; }
    await this.unheld();
    if (!this.swept) {
      const message = (error: unknown) => error instanceof Error ? error.message : String(error);
      // No trees folder: no earlier office recorded one, so there is nothing to read or sweep.
      if (existsSync(treesDir(this.root))) {
        try { this.earlierTrees ??= await readVerifiedTrees(this.root, ops.trust); } catch (error) { throw new Error(`earlier trees not swept, and no soldier starts: ${message(error)}`); }
        let swept: Awaited<ReturnType<typeof sweepTrees>>;
        try { swept = await sweepTrees(this.root, ops); } catch (error) { throw new Error(`earlier trees not swept, and no soldier starts: ${message(error)}`); }
        if (swept.swept || swept.left.length || swept.unhandled || swept.kept.length) this.record({ type: "swept", data: swept });
        if (swept.left.length || swept.unhandled || swept.kept.length) {
          const named = swept.left.map((one) => `${one.pid}${one.command ? ` ${one.command}` : ""}`).join(", ");
          const kept = swept.kept.map((one) => `${one.id} (${one.reason})`).join(", ");
          throw new Error(`earlier trees still run, and no soldier starts until they stop: ${named || "no process named"}${swept.unhandled ? `; ${swept.unhandled} job(s) this machine can't end` : ""}${kept ? `; kept: ${kept}` : ""}`);
        }
      } else this.earlierTrees ??= [];
      this.swept = true;
    }
    const trees = this.earlierTrees ?? [];
    // An office is stopped only when its probe compares "different" with its record; a probe that can't tell is unknown.
    const identity = async (id: string): Promise<"running" | "stopped" | "unknown"> => {
      const office = trees.find((tree) => tree.id === id.replace(/-r\d+$/, ""))?.lines.find((line) => line.kind === "post-office");
      if (!office || !("pid" in office)) return "unknown";
      const now = await ops.probe(office.pid).catch(() => "unknown" as const);
      if (now === "unknown") return "unknown";
      const compared = compareStart(office, now === "absent" ? undefined : now);
      return compared === "same" ? "running" : compared === "different" ? "stopped" : "unknown";
    };
    const unresolved = (id: string, what: string) => this.record({ type: "startup", data: { session: id, unresolved: true, line: `${what} left: the post office that ran it can't be identified as stopped` } });
    let pending: unknown, done: Set<string> | undefined;
    for (const name of (await readdir(turnsDir(this.root)).catch(() => [] as string[])).filter((name) => name.endsWith(".json"))) {
      const id = name.slice(0, -".json".length), file = join(turnsDir(this.root), name);
      const state = await identity(id);
      if (state === "unknown") unresolved(id, `${id}'s turn`);
      if (state !== "stopped") continue;
      let turn: { turn?: string; soldier?: string; time?: string; base?: ReturnType<typeof stateToJson> } = {};
      try { turn = JSON.parse(await readFile(file, "utf8")); } catch { /* reported as missing below */ }
      // A turn whose completion is already on disk was reported; only its baseline is left to remove.
      const turnId = turn.turn ?? `${id}:unreadable`;
      if ((done ??= await completedTurns(this.root)).has(turnId)) { await unlink(file).catch(() => {}); continue; }
      const who = `${turn.soldier ? this.names.get(turn.soldier) ?? turn.soldier : id}'s turn at ${turn.time ? new Date(turn.time).toTimeString().slice(0, 5) : "an unknown time"}`;
      let line = `${who} not checked: baseline missing`;
      if (turn.base) {
        try {
          const changes = diffState(stateFromJson(turn.base), await this.exclusive(() => this.guardState()));
          line = `${who} checked after its post office stopped: this compares the checkout now with the turn's start; the last post office's log ends at ${this.lastLogEnd ?? "an unknown time"}, and changes made since then, the owner's own included, show too: ${changes.length ? changes.join("; ") : "no change"}`;
        } catch (error) {
          // WSP-10: a held or refused check keeps the baseline for the next attempt.
          pending ??= error;
          this.record({ ...(turn.soldier ? { soldier: turn.soldier } : {}), type: "late_guard", data: { session: id, pending: true, line: `${who} not checked yet: ${String(error)}` } });
          continue;
        }
      }
      this.record({ ...(turn.soldier ? { soldier: turn.soldier } : {}), type: "late_guard", data: { session: id, line } });
      try {
        await this.durable();
        await completeTurn(this.root, { turn: turnId, session: id, late: true, line });
        done.add(turnId);
      } catch (error) {
        // The baseline stays as evidence; the next attempt reports the turn again rather than lose it.
        pending ??= error;
        continue;
      }
      await unlink(file).catch(() => {});
    }
    for (const name of (await readdir(snapshotsDir(this.root)).catch(() => [] as string[])).filter((name) => name.endsWith(".json"))) {
      const id = name.slice(0, -".json".length), file = join(snapshotsDir(this.root), name);
      const state = await identity(id);
      if (state === "unknown") unresolved(id, `${id}'s snapshot`);
      if (state !== "stopped") continue;
      let recorded: { path?: string; root?: string; gitDir?: string; head?: string } = {};
      try { recorded = JSON.parse(await readFile(file, "utf8")); } catch { /* reported below */ }
      // WSP-11: the root the snapshot was made under, as recorded; the current setting only for records older than that.
      const root = recorded.root ?? (this.snapshots.ok ? this.snapshots.root : undefined);
      if (!recorded.path || !root) { unresolved(id, `${id}'s snapshot (no usable record)`); continue; }
      const snapshot: Snapshot = { path: recorded.path, subfolder: dirname(recorded.path), gitDir: recorded.gitDir ?? "", commonDir: this.repo.commonDir };
      try {
        if (!recorded.gitDir) {
          // A snapshot started but not recorded as made: removed as one that timed out (WSP-10). A kill after `worktree add`
          // leaves a registered worktree, so git removes it first (its entry with it); a folder git doesn't know is deleted (198 C1).
          if (lstatSync(snapshot.path, { throwIfNoEntry: false })?.isDirectory() && within(realish(root), realish(snapshot.path)) && realish(snapshot.path) !== realish(root)) {
            await this.unheld();
            const gone = await this.officeGit.run(["worktree", "remove", "--force", "--force", snapshot.path], "snapshot");
            // The entry stays when git refuses; the record says so (208 C1).
            if (gone.code !== 0) this.record({ type: "snapshot", data: { session: id, worktreeRemove: { code: gone.code, stderr: gone.stderr.trim().slice(0, 200) } } });
          }
          removeInside(root, snapshot.path);
          this.record({ type: "snapshot", data: { session: id, removed: true, made: false } });
          await this.durable();
          await unlink(file).catch(() => {});
          continue;
        }
        if (!existsSync(snapshot.path)) {
          // An orphan: its folder is gone, its worktree entry may not be. Only that entry goes, never a repository-wide prune.
          const admin = resolve(snapshot.gitDir);
          const entry = within(resolve(this.repo.commonDir, "worktrees"), admin) && existsSync(admin);
          this.record({ type: "snapshot", data: { session: id, orphan: true, line: `${id}'s snapshot at ${snapshot.path} was gone; ${entry ? "its worktree entry is removed" : "it left no worktree entry"}` } });
          await this.durable();
          if (entry) rmSync(admin, { recursive: true, force: true });
          await unlink(file).catch(() => {});
          continue;
        }
        // The git identity recorded as the snapshot was made, never re-read from the snapshot (WSP-10).
        await this.unheld();
        const own = this.git({ gitDir: snapshot.gitDir, workTree: snapshot.path, commonDir: snapshot.commonDir });
        const status = await own.run(["status", "--porcelain", "--untracked-files=all"], "guard");
        if (status.code !== 0) throw new Error(`git status failed: ${status.stderr.trim() || `exit ${status.code}`}`);
        const headNow = recorded.head ? await own.run(["rev-parse", "HEAD"], "guard") : undefined;
        await this.unheld();
        if (headNow && headNow.code !== 0) throw new Error(`git rev-parse HEAD failed: ${headNow.stderr.trim() || `exit ${headNow.code}`}`);
        const files = status.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3));
        const head = headNow && headNow.stdout.trim() !== recorded.head ? { from: recorded.head!, to: headNow.stdout.trim() } : undefined;
        if (files.length || head) {
          const what = [...(files.length ? [`writes: ${files.join(", ")}`] : []), ...(head ? [`HEAD moved from ${head.from} to ${head.to}`] : [])];
          this.record({ type: "read_violation", data: { session: id, files, ...(head ? { head } : {}), line: `a read-only snapshot the last post office left had ${what.join("; ")}` } });
        }
        // The report is on disk before the snapshot it describes goes.
        await this.durable();
      } catch (error) {
        pending ??= error;
        this.record({ type: "snapshot", data: { session: id, pending: true, reason: String(error) } });
        continue;
      }
      // An earlier office's snapshot the hold restored from its record: its removal is marked as this office's own are,
      // so the folder going isn't held (WSP-10). One the hold never knew is left as it is.
      this.registered.set(slashKey(snapshot.gitDir), { gitDir: snapshot.gitDir, workTree: snapshot.path, commonDir: snapshot.commonDir });
      if (!await this.dropSnapshot(snapshot, undefined, root)) pending ??= new Error(`the snapshot ${snapshot.path} could not be removed`);
    }
    await this.logPending;
    if (pending) throw pending;
  }

  /** Waits for the log's pending lines; throws if a write failed, so what they report is kept (PO-5). */
  private async durable(): Promise<void> {
    await this.logPending;
    if (this.logFailure) throw this.logFailure;
  }

  /** Throws while WSP-10's hold is on: nothing office-side runs git then. */
  private async unheld(): Promise<void> {
    const state = await this.hold?.check();
    if (state?.held) throw new HarnessGitHeld(state.line);
  }

  /** The worktree a held `worktree add` made: its registration and its folder, each only inside its own root. Its branch stays, recorded. */
  private dropHeldWorktree(path: string) {
    let admin: string | undefined;
    try { admin = resolve(path, readFileSync(join(path, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim()); } catch { /* no .git file: nothing registered */ }
    try {
      if (admin) removeInside(join(this.repo.commonDir, "worktrees"), admin);
      removeInside(join(this.root, ".shadow", "worktrees"), path);
      this.record({ type: "git_hold", data: { removedWorktree: path } });
    } catch (error) { this.record({ type: "git_hold", data: { leftoverWorktree: path, reason: String(error) } }); }
  }

  /** Harness git for a write session: the folder's own, and each worktree's bound to the identity read as it is made. */
  private sessionGit(): SessionGit {
    return {
      repo: async (args, kind) => {
        if (args[0] !== "worktree" || args[1] !== "add") return this.officeGit.run(args, kind);
        // A hold on the check after `worktree add` comes once the worktree exists: take it out again, without git (C1).
        const path = args.at(-2)!, before = existsSync(path);
        try { return await this.officeGit.run(args, kind); } catch (error) {
          if (error instanceof HarnessGitHeld && !before && existsSync(path)) this.dropHeldWorktree(path);
          throw error;
        }
      },
      worktree: (path) => { const git = this.harness(findRepo(path)); return (args, kind) => git.run(args, kind); },
    };
  }

  /** The folder's checkout state for the guard, by harness git, each command between two hold checks (WSP-10). */
  private async guardState(): Promise<RepoState> { return harnessState(this.guardRun, this.root); }

  /** A guard command in the folder by harness git, its output or a throw. */
  private readonly guardRun: RunText = async (args) => {
    const result = await this.officeGit.run(args, "guard");
    if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout;
  };

  private check(): void {
    if (this.closed) throw new Error("post office is closed");
    if (this.logFailure) throw new Error(`post office log failed: ${this.logFailure.message}`);
  }

  private record(event: OfficeEvent, session?: Session, toLogOnly = false): void {
    const safe = redact(event, this.secrets) as OfficeEvent;
    if (!toLogOnly) this.options.onEvent?.(safe);
    const opening = session && event.type === "opened" ? session.id : undefined;
    this.logPending = this.logPending.then(async () => {
      if (opening) this.openedWrites.add(opening);
      try { await this.logs.write(session ? session.id : "post-office", { ...safe, time: new Date().toISOString() }); }
      finally { if (opening) this.openedWrites.delete(opening); }
    }).catch((error: unknown) => {
      this.logFailure = error instanceof Error ? error : new Error(String(error));
      // A broken audit must stop further work; close also resolves a turn waiting for native output.
      if (!this.closed) void this.close().catch(() => {});
    });
  }

  private trustDeps() {
    return { home: this.options.trustHome ?? homedir(), log: (line: string) => this.record({ type: "trust_record", data: { line } }) };
  }

  /** ARM-7: the record is named for the common git directory as harness git prints it, lower-cased on Windows. A failed read is not cached. */
  private repoKey(): Promise<string> {
    return this.commonDir ??= this.officeGit.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], "other").then((out) => {
      if (out.code !== 0) { this.commonDir = undefined; throw new Error(`the repository's common git directory can't be read: ${out.stderr.trim()}`); }
      return normalizeCommonDir(out.stdout.trim());
    }).catch((error: unknown) => { this.commonDir = undefined; throw error; });
  }

  /**
   * ARM-7, the gate every fresh open and restart passes. Each policy file is read once and hashed (C1); any untrusted
   * one raises the card. Only then is the roster parsed, from those same bytes. C7: a working tree whose files were
   * all accepted elsewhere gets its own last-trusted list recorded now, so a file later removed here shows as gone.
   */
  private async trusted(): Promise<Trusted> {
    const commonDir = await this.repoKey();
    const files = await readPolicyFiles(this.root);
    const deps = this.trustDeps(), worktree = slashKey(this.root);
    // C5's store check: a store that fails it, or can't be checked, holds no consent; the use says why and starts nothing.
    const record = await readRecord(deps, commonDir).catch((error: unknown) => {
      if (error instanceof TrustStoreUnsafe) throw new Error(`nothing was started: the trust store can't be trusted, so no file counts as accepted: ${error.message}`);
      throw error;
    });
    // ARM-9: the soldier policy loaded at start is one more item of the one card, beside the folder's files.
    const policy = policyTrust(record, worktree, this.policy, this.policySoldiers(files));
    const untrusted = [...untrustedFiles(record, worktree, files), ...policy.untrusted];
    if (untrusted.length) throw this.raiseCard(record, untrusted, files, undefined, undefined, policy);
    // F7: a card whose gate now passes accepts nothing more: the folder's once its files are accepted (or put back), a
    // checkout's `.mcp.json` once its bytes were accepted elsewhere.
    const card = this.card;
    if (card && (card.folder || card.shown.every((file) => !!file.hash && isAccepted(record, file.name, file.hash)))) { this.card = undefined; this.cardSoldiers = []; }
    const loaded = this.options.roster ? { roster: this.roster, names: this.names } : rosterFromFiles(files);
    const listed = record?.worktrees[worktree] ?? {};
    const present = [...files.map(({ name, hash }) => ({ name, hash })), ...policy.current];
    if (present.some((file) => listed[file.name] !== file.hash)) {
      const seen = await observe(deps, { commonDir, worktree, current: present });
      if (!seen.ok) throw new Error(`the trust record could not be updated, so nothing was started: ${seen.reason}`);
    }
    this.roster = loaded.roster;
    this.names = loaded.names;
    return { commonDir, record, files, policy, ...loaded };
  }

  /**
   * Every soldier `shadow.config.json` names, for the policy row's `changes` (ARM-9). Read leniently, from the bytes the
   * gate already hashed: a config that doesn't parse names none here, and its own error comes after the card is accepted.
   */
  private policySoldiers(files: readonly PolicyFileRead[]): PolicySoldier[] {
    // Review 274 C1: the card names a soldier by its shown name, not its config key; `key` here is only what the row displays.
    if (this.options.roster) return [...this.roster.soldiers.values()].map(({ key, cli, model }) => ({ key: this.names.get(key) ?? key, cli, model }));
    const config = files.find((file) => file.name === "shadow.config.json");
    try {
      const text = config ? config.bytes.toString("utf8") : shipped("shadow.config.json");
      const soldiers = Object.entries(parseConfig(text).soldiers);
      let names: ReadonlyMap<string, string> = new Map();
      try { names = resolveShadowNames(soldiers.map(([key]) => key), configuredNames(text)); } catch { /* a bad name is the config's own error after the card */ }
      return soldiers.map(([key, one]) => ({ key: names.get(key) ?? key, cli: one.cli, model: one.model }));
    } catch { return []; }
  }

  /**
   * ARM-7 (C4): the folder's one card. Each file with its full hash (a gone one's last trusted), the soldiers set above
   * supervised and the servers. A card with the same content keeps its identity, so two uses that meet it share one.
   */
  private raiseCard(record: TrustRecord | null, untrusted: Untrusted[], current: PolicyFileRead[], soldier?: string, mcp?: Buffer, policy?: PolicyTrust): TrustNeeded {
    const last = record?.worktrees[slashKey(this.root)] ?? {};
    const shown = untrusted.map((file) => ({ ...file, hash: file.hash ?? last[file.name] ?? null }));
    // Review 230 C3: the soldier is not part of the card's print, so every use meeting the same bytes shares one identity.
    // The soldier policy's row comes from `policyTrust`, with its source and changes; it is never named for a soldier.
    const rows: TrustRow[] = shown.filter((file) => file.name !== SOLDIER_POLICY).map((file) => ({ kind: "file", name: file.name, state: file.status, hash: file.hash ?? "" }));
    rows.push(...(policy?.rows ?? []));
    const bytesOf = (name: PolicyFile) => shown.some((file) => file.name === name && file.status !== "gone") ? current.find((file) => file.name === name)?.bytes : undefined;
    const config = soldier ? undefined : bytesOf("shadow.config.json");
    // F10: every server stays counted, but the card lists at most CARD_ROWS of each kind, `full` soldiers and remote servers
    // first so the cap never hides them before others, and a secret in a command line or URL is redacted.
    const first = <T>(list: T[], up: (one: T) => boolean) => [...list.filter(up), ...list.filter((one) => !up(one))];
    if (config) rows.push(...capped(first(aboveSupervised(config), (row) => row.kind === "soldier" && row.autonomy === "full"), (count) => ({ kind: "soldier", name: `+${count} more`, cli: "-", model: "-", autonomy: "see shadow.config.json" })));
    const servers = mcp ?? bytesOf(".mcp.json");
    const clean = (text: string) => String(redact(text, this.secrets));
    if (servers) rows.push(...capped(first(mcpServers(servers), (server) => /^[a-z][a-z0-9+.-]*:\/\//i.test(server.target)).map((server) => ({ kind: "server" as const, file: ".mcp.json", name: clean(server.name), target: clean(server.target) })),
      (count) => ({ kind: "server", file: ".mcp.json", name: `+${count} more`, target: "see .mcp.json; its hash covers them" })));
    const fixed = { shown, current: [...current.map(({ name, hash }) => ({ name, hash })), ...(policy?.current ?? [])], hashes: rows.flatMap((row) => row.kind === "file" ? [row.hash] : []), rows };
    const print = JSON.stringify(fixed);
    const perSoldier = (row: TrustRow) => row.kind === "file" && row.name !== SOLDIER_POLICY;
    const named = (list: TrustRow[]) => soldier ? list.map((row) => perSoldier(row) ? { ...row, soldier } : row) : list;
    const fresh = this.card?.print !== print;
    if (fresh) { this.card = Object.freeze({ id: randomUUID(), print, folder: !soldier, ...fixed }); this.cardSoldiers = []; }
    const shownCard = this.card!;
    const joined = !!soldier && !this.cardSoldiers.includes(soldier);
    if (joined) this.cardSoldiers.push(soldier);
    // Review 231 C1: a soldier that meets a card already shown joins it, and the event is sent again under the same identity,
    // with one file row per soldier, so a reader of the log sees every soldier the one acceptance covers.
    if (fresh || joined) {
      const who = this.cardSoldiers;
      const shownRows = who.length > 1 ? rows.flatMap((row): TrustRow[] => perSoldier(row) ? who.map((one) => ({ ...row, soldier: one })) : [row]) : named(rows);
      this.record({ type: "trust_card", data: { card: shownCard.id, rows: shownRows, ...(who.length ? { soldiers: [...who] } : {}), line: TRUST_WAIT } });
    }
    return new TrustNeeded({ trust: { card: shownCard.id, rows: named(shownCard.rows) } });
  }

  /**
   * ARM-7: the owner typed "Trust these files" for card `card`. Only the current card's identity, with exactly its
   * file hashes in order, is accepted (C4); anything else is stale and accepts nothing. The hashes are recorded for
   * every working tree of the repository, then each restart waiting on the card goes on.
   */
  async trust(card: unknown, hashes: unknown): Promise<{ ok: true }> {
    this.check();
    const shown = this.card;
    if (!shown || typeof card !== "string" || card !== shown.id) throw new Error("that trust card is no longer the one waiting; nothing was accepted. Repeat the command to see the current card");
    if (!Array.isArray(hashes) || hashes.length !== shown.hashes.length || hashes.some((hash, at) => hash !== shown.hashes[at])) throw new Error("the hashes are not the ones the trust card showed; nothing was accepted");
    const result = await accept(this.trustDeps(), { commonDir: await this.repoKey(), worktree: slashKey(this.root), shown: shown.shown, current: shown.current });
    if (!result.ok) throw new Error(`nothing was accepted: ${result.reason}`);
    if (this.card === shown) this.card = undefined;
    this.accepts++;
    this.record({ type: "trust_accepted", data: { card: shown.id, hashes: shown.hashes } });
    for (const session of this.sessions.values()) {
      if (!session.trustWait) continue;
      this.restart(session, true);
      // Review 316 C1 (MSG-3): the queue the card held goes behind that restart, or parks again on a new card.
      const queue = this.draining.get(session.spec.key);
      if (queue?.parked === "trust") { queue.parked = undefined; this.drain(session.spec.key, queue); }
    }
    return { ok: true };
  }

  /** The commit a new checkout is made from, fixed once so its own policy files are checked at that commit (C2). */
  private async headCommit(): Promise<string> {
    const out = await this.officeGit.run(["rev-parse", "--verify", "HEAD^{commit}"], "other");
    const commit = out.stdout.trim();
    if (out.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`the folder's HEAD can't be read, so nothing was started: ${out.stderr.trim()}`);
    return commit;
  }

  /** ARM-7: a session's own `.mcp.json` or `.claude/settings.json` that no working tree accepted raises one card, named for the soldier. */
  private checkoutCard(key: string, policy: Trusted, found: { name: CheckoutFile; bytes: Buffer }[]): void {
    const untrusted = found.filter(({ name, bytes }) => !isAccepted(policy.record, name, sha256(bytes)));
    if (untrusted.length === 0) return;
    const rows = untrusted.map(({ name, bytes }): Untrusted => ({ name, status: policy.record?.accepted[name]?.length ? "changed" : "new", hash: sha256(bytes) }));
    const mcp = untrusted.find(({ name }) => name === ".mcp.json")?.bytes;
    throw this.raiseCard(policy.record, rows, policy.files, this.names.get(key) ?? shadowName(key), mcp, policy.policy);
  }

  /**
   * C2 (ARM-7, WSP-11): the `.mcp.json` and `.claude/settings.json` a checkout of `commit` will hold, read by harness git
   * with checkout's own conversions before the checkout is made. One no working tree accepted raises the card, and
   * nothing is made. Review 294 C1: `claude -p` runs a committed settings file's hooks with no prompt, as it starts
   * a committed `.mcp.json`'s servers. Only a file entry counts: a folder or submodule at the path is read as nothing.
   */
  private async checkoutFiles(key: string, policy: Trusted, commit: string): Promise<void> {
    const found: { name: CheckoutFile; bytes: Buffer }[] = [];
    for (const name of checkoutFiles(policy, key)) {
      const listed = await this.officeGit.run(["ls-tree", commit, "--", name], "other");
      if (listed.code !== 0) throw new Error(`the checkout's ${name} can't be read, so nothing was started: ${listed.stderr.trim()}`);
      if (!listed.stdout.split("\n").some((line) => /^\d+ blob [0-9a-f]+\t/.test(line) && line.slice(line.indexOf("\t") + 1) === name)) continue;
      // F4: the commit's own attributes decide the conversions, never the folder's uncommitted `.gitattributes`; `commit` is a full ID (headCommit).
      // Review 241 C3: git before 2.41 has no `--attr-source` and fails closed, saying which git is needed instead of its usage text.
      const out = await this.officeGit.run([`--attr-source=${commit}`, "cat-file", "--filters", `${commit}:${name}`], "other");
      if (out.code === 129 && /unknown option:?\s+--attr-source/.test(out.stderr)) throw new Error(`the checkout's ${name} can't be read, so nothing was started: this git is older than ${MIN_GIT_ATTR_SOURCE}, the first to read a file by the commit's own attributes (--attr-source); update git`);
      if (out.code !== 0) throw new Error(`the checkout's ${name} can't be read, so nothing was started: ${out.stderr.trim()}`);
      found.push({ name, bytes: out.bytes ?? Buffer.from(out.stdout, "utf8") });
    }
    this.checkoutCard(key, policy, found);
  }

  /** C2: the made checkout's own files, read once just before its CLI starts there: only accepted bytes, or none, go on. */
  private async checkedFiles(key: string, policy: Trusted, cwd: string): Promise<void> {
    const found: { name: CheckoutFile; bytes: Buffer }[] = [];
    for (const name of checkoutFiles(policy, key)) {
      try { found.push({ name, bytes: await readFile(join(cwd, name)) }); } catch (error) {
        // Claude Code reads nothing at a missing path, under a `.claude` that is a file, or at a folder.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") continue;
        throw error;
      }
    }
    this.checkoutCard(key, policy, found);
  }

  /** `army` for the owner's own use (ARM-7): it passes the gate first, so an untrusted folder answers with the card. */
  async armyTrusted(): Promise<unknown> {
    this.check();
    await this.trusted();
    return this.army();
  }

  army(): unknown {
    this.check();
    return [...this.roster.soldiers.values()].map((spec) => {
      const session = this.sessions.get(spec.key);
      return { ...spec, name: this.names.get(spec.key) ?? spec.key, supported: unopened(spec.cli) === undefined, state: session?.down ? "down" : session?.active ? "working" : session ? "idle" : "closed", restarts: session?.restarts ?? 0 };
    });
  }

  async open(key: string, options: TurnOptions = {}): Promise<{ soldier: string; cwd: string; session: string; branch?: string }> {
    this.check();
    // SES-4: the fresh session an accepted handoff starts is that accept's, with its summary.
    if (this.handoffs.get(key)?.accepting) throw new Error(`${key} is starting a fresh session from its handoff; open it once that is done`);
    let existing = this.sessions.get(key);
    if (existing?.down) {
      if (existing.containmentFailed && !await this.nothingStarted(existing)) {
        // PO-15: a reconnect starts the CLI only once no process the failure named still runs; unnamed ones keep it down.
        const ops = this.ops, left = await this.leftovers(existing);
        if (left !== "unknown" && !this.downSoldiers.isDown(key)) this.downSoldiers.fail(key, left);
        if (left === "unknown" || !ops || !(await this.downSoldiers.mayStart(key, this.processOps(ops, left)))) {
          throw new Error("native descendants were not confirmed stopped; end this caller and inspect them before starting another session");
        }
      }
      if (existing.active) throw new Error("cannot reconnect while the previous turn is finalizing");
      await existing.channel?.close();
      await this.releaseWrite(existing);
      await this.settleLogs(existing);
      // A tainted snapshot keeps the partial work its guard line names; an untainted one goes, logged, as at close.
      // A failed removal keeps the session down and its snapshot recorded: the next reconnect or close tries again,
      // and the logged intent lets a later start finish it (PO-1 startup).
      if (existing.snapshot && !existing.tainted && !await this.dropSnapshot(existing.snapshot, existing)) {
        throw new Error(`the old snapshot ${existing.snapshot.path} could not be removed; reconnect or close ${key} to try again`);
      }
      if (existing.snapshot && existing.tainted) this.record({ soldier: key, type: "snapshot", data: { path: existing.snapshot.path, retained: true } }, existing);
      if (existing.containmentFailed) await this.removeTree(existing)?.catch(() => {});
      // A fresh snapshot keeps partial work in the previous one, never silently repeats it.
      this.sessions.delete(key);
      existing = undefined;
    }
    const session = await this.session(key, options.claims, options.exact);
    // MSG-3 (review 307 C5): the queue the soldier kept while it was down goes, in order, now it is back.
    const queue = this.draining.get(key);
    if (queue?.parked === "down" || queue?.parked === "trust") { queue.parked = undefined; this.drain(key, queue); }
    return { soldier: key, cwd: session.cwd, session: session.id, ...(session.write ? { branch: session.write.ws.branch } : {}) };
  }

  /** SES-8: the soldier's handoff line, kept below the window its CLI reported. */
  private lineOf(session: Session): number {
    return handoffLineFor(this.options.handoffAt?.[session.spec.key], session.meter?.meter.contextWindow);
  }

  /** SES-2, SES-3: the soldier's meter on its own handoff line, for the panes; undefined until its CLI has reported a size. */
  meter(key: string): MeterReading | undefined {
    const session = this.sessions.get(key);
    return session?.meter && readMeter(session.meter.meter, this.lineOf(session));
  }

  /** SES-4: the soldier's open handoff, for its card: preparing it, or ready with the summary (or why there is none). */
  handoff(key: string): HandoffView | undefined {
    const handoff = this.handoffs.get(key);
    if (!handoff) return undefined;
    const ready = handoff.state === "ready";
    const choices: HandoffChoice[] = !ready ? [] : [...(handoff.summary === undefined ? [] : ["accept" as const]), "edit", ...(this.retriable(key, handoff) ? ["retry" as const] : []), "keep going"];
    return { state: ready ? "handoff ready" : "preparing handoff", ...(handoff.summary === undefined ? {} : { summary: handoff.summary }),
      ...(handoff.reason === undefined ? {} : { reason: handoff.reason }), held: handoff.held.length, choices };
  }

  /** Review 307 C3, 318 C3: a summary can be asked again only of the conversation that reached the line, still up (resumed or not). */
  private retriable(key: string, handoff: Handoff): Session | undefined {
    const session = this.sessions.get(key);
    return handoff.summary === undefined && session?.id === handoff.session && !session.down && session.conversation === handoff.conversation ? session : undefined;
  }

  /** SES-4: at the handoff line (or, after "keep going", 20k past it), messages are held and the soldier is asked for its summary. */
  private lineReached(session: Session): void {
    const key = session.spec.key;
    if (!this.options.handoffHold || this.closed || session.down || this.handoffs.has(key) || this.sessions.get(key) !== session) return;
    const reading = readMeter(session.meter!.meter, this.lineOf(session));
    // Review 307 C4: after keep going, the 20k is counted from the choice; a compaction below the line keeps that target.
    if (!reading || reading.fraction < 1 || (session.askAt !== undefined && reading.contextTokens < session.askAt)) return;
    session.askAt = undefined;
    const handoff: Handoff = { state: "preparing", session: session.id, conversation: session.conversation, held: [] };
    this.handoffs.set(key, handoff);
    // A queue a stop parked (MSG-9) waits on the card now; one with a turn running joins it when that turn ends.
    const queue = this.draining.get(key);
    if (queue && !queue.busy) { handoff.held.push(...queue.waiting.splice(0)); this.draining.delete(key); }
    this.record({ soldier: key, type: "handoff", data: { state: "preparing handoff", contextTokens: reading.contextTokens, handoffLine: reading.handoffLine } }, session);
    void this.askHandoff(session, handoff);
  }

  /** SES-4: the request goes once the running turn has ended; a turn that ends without a summary leaves the card ready with its reason. */
  private async askHandoff(session: Session, handoff: Handoff, retry = false): Promise<void> {
    const key = session.spec.key;
    let summary: string | undefined, reason: string | undefined;
    try {
      // The turn that reached the line, and any restart it left, end first; a stop on that turn stops the request too (MSG-9).
      while (session.active || session.restart) await (session.active ?? session.restart)!.catch(() => {});
      if (!retry && session.stopRequested) throw new Error("you stopped the turn before the request went");
      if (session.trustWait) throw session.trustWait;
      if (session.down || this.sessions.get(key) !== session) throw new Error(`${key}'s session ended before the request went`);
      // Review 307 C3, 318 C3: a restart that resumed the conversation by id (CH-9) still holds it; a fresh one does not.
      if (session.conversation !== handoff.conversation) throw new Error(CONTEXT_LOST);
      const result = await this.turn(session, HANDOFF_REQUEST);
      if (session.conversation !== handoff.conversation) throw new Error(CONTEXT_LOST);
      if (result.status === "completed" && result.text.trim()) summary = result.text.trim();
      else reason = result.error?.message ?? (result.status === "completed" ? "the soldier's reply was empty" : `the turn ${result.status}`);
    } catch (error) { reason = message(error); }
    if (this.handoffs.get(key) !== handoff || handoff.state !== "preparing") return;
    Object.assign(handoff, { state: "ready" }, summary === undefined ? {} : { summary }, reason === undefined ? {} : { reason });
    this.record({ soldier: key, type: "handoff", data: { state: "handoff ready", ...(reason === undefined ? {} : { reason }) } }, session);
  }

  /** SES-4, MSG-3, MSG-9: waits while the soldier's handoff is open, or behind its queue; returns the call that lets the next one on. */
  private heldForHandoff(key: string): Promise<(stopped: boolean) => void> {
    const handoff = this.handoffs.get(key);
    const queue = handoff ? undefined : this.draining.get(key);
    if (!handoff && !queue) return Promise.resolve(() => {});
    if (handoff) this.record({ soldier: key, type: "notice", data: { kind: "held", message: `${key}: the message waits for your handoff choice` } });
    return new Promise((go, fail) => {
      if (handoff) { handoff.held.push({ go, fail }); return; }
      // MSG-9: after a stop, the owner's new message goes first and the held queue follows it.
      if (queue!.parked === "stopped") { queue!.waiting.unshift({ go, fail }); queue!.parked = undefined; this.drain(key, queue!); }
      else queue!.waiting.push({ go, fail });
      if (queue!.parked === "trust") this.retryTrust(key, queue!);
    });
  }

  /** Review 318 C2 (C6, MSG-3): a message sent during the trust hold says so and runs the gate again; one that passes lets the queue go. */
  private retryTrust(key: string, queue: Queue): void {
    this.record({ soldier: key, type: "notice", data: { kind: "held", message: `${key}: ${queue.waiting.length} queued message(s) wait for the trust card` } });
    const session = this.sessions.get(key);
    if (session?.trustWait) this.restart(session, true);
    const release = () => { if (queue.parked === "trust" && !(session?.trustWait instanceof TrustNeeded)) { queue.parked = undefined; this.drain(key, queue); } };
    if (session?.restart) void session.restart.finally(release); else release();
  }

  /**
   * SES-4, MSG-3: the next queued message goes once the one before has ended; an open card takes the rest. MSG-9 (review 307
   * C2): a stopped turn parks the rest until g or a new message. MSG-3 (review 307 C5): while the soldier is down, such as for
   * a login, the queue stays in order until a reconnect brings it back.
   */
  private drain(key: string, queue: Queue): void {
    if (this.draining.get(key) !== queue || queue.busy || queue.parked) return;
    const open = this.handoffs.get(key);
    if (open) open.held.unshift(...queue.waiting.splice(0));
    if (!queue.waiting.length) { this.draining.delete(key); return; }
    const session = this.sessions.get(key);
    // Review 313 C1 (MSG-3): after a CLI exit the queue waits for the restart; one that leaves the soldier down parks it below.
    if (session?.restart) { void session.restart.finally(() => this.drain(key, queue)); return; }
    // Review 316 C1 (MSG-3): one that met a trust card holds the queue until trust() or a reconnect; nothing goes onto the card.
    if (session?.trustWait instanceof TrustNeeded) {
      queue.parked = "trust";
      this.record({ soldier: key, type: "notice", data: { kind: "held", message: `${key}: ${queue.waiting.length} queued message(s) wait for the trust card` } });
      return;
    }
    if (session?.down) {
      queue.parked = "down";
      this.record({ soldier: key, type: "notice", data: { kind: "held", message: `${key}: ${queue.waiting.length} queued message(s) send when ${key} is back` } });
      return;
    }
    const one = queue.waiting.shift()!;
    queue.busy = true;
    let once = false;
    one.go((stopped) => {
      if (once) return;
      once = true;
      queue.busy = false;
      // Review 311 C2: with a card open, the rest goes onto it (drain, below), ahead of anything sent later.
      if (stopped && queue.waiting.length && !this.handoffs.has(key)) {
        queue.parked = "stopped";
        this.record({ soldier: key, type: "notice", data: { kind: "held", message: `${key}: the turn was stopped, so ${queue.waiting.length} queued message(s) wait for you` } });
      }
      this.drain(key, queue);
    });
  }

  /** MSG-9 g: the queue a stop held goes, in order. */
  sendHeld(key: string): void {
    this.check();
    const queue = this.draining.get(key);
    if (queue?.parked !== "stopped") throw new Error(`${key} has no queue held after a stop`);
    queue.parked = undefined;
    this.drain(key, queue);
  }

  /** MSG-3: a queue whose session closed fails each waiting message with the reason, never silently; one in flight ends on its own. */
  private dropQueue(key: string, reason: string): void {
    const queue = this.draining.get(key);
    if (!queue) return;
    this.draining.delete(key);
    for (const held of queue.waiting.splice(0)) held.fail(new Error(`${key}: ${reason}; the message was not sent`));
  }

  private readyCard(key: string): Handoff {
    this.check();
    const handoff = this.handoffs.get(key);
    if (!handoff) throw new Error(`${key} has no handoff card open`);
    if (handoff.state !== "ready") throw new Error(`${key} is still preparing its handoff; stop its turn to choose now`);
    if (handoff.accepting) throw new Error(`${key}'s handoff is already being accepted`);
    return handoff;
  }

  /** The card closes and its held messages go, first in, first out, behind any still queued; a new card holds the rest. */
  private endHandoff(key: string, handoff: Handoff, choice: string): void {
    if (this.handoffs.get(key) === handoff) this.handoffs.delete(key);
    this.record({ soldier: key, type: "handoff", data: { state: "closed", choice } });
    const queue = this.draining.get(key) ?? { waiting: [] };
    queue.waiting.push(...handoff.held.splice(0));
    if (!queue.waiting.length) return;
    this.draining.set(key, queue);
    this.drain(key, queue);
  }

  /** Nothing held is dropped silently (MSG-3): each held message fails with the reason. */
  private dropHandoff(key: string, reason: string): void {
    const handoff = this.handoffs.get(key);
    if (!handoff) return;
    this.handoffs.delete(key);
    this.record({ soldier: key, type: "handoff", data: { state: "closed", reason } });
    for (const held of handoff.held.splice(0)) held.fail(new Error(`${key}: ${reason}; the message was not sent`));
  }

  /** SES-4 `a`: the session closes, keeping its log, and a fresh one starts with the summary; held messages then go to it, in order. */
  async acceptHandoff(key: string): Promise<{ session: string }> {
    // Review 307 C3: plain accept needs a summary from the conversation that reached the line.
    const handoff = this.readyCard(key);
    if (handoff.summary === undefined) throw new Error(`${key}'s handoff has no summary (${handoff.reason ?? "none was written"}); ${this.retriable(key, handoff) ? "retry, " : ""}edit it or keep going`);
    return this.freshAfterHandoff(key, undefined);
  }

  /** SES-4, review 307 C3: asks the same conversation again for its summary, with the held messages still waiting. */
  retryHandoff(key: string): void {
    const handoff = this.readyCard(key);
    const session = this.retriable(key, handoff);
    if (!session) throw new Error(`${key}'s handoff can't be asked again: ${handoff.summary === undefined ? "the session that reached the line is gone" : "it has its summary"}; edit it or keep going`);
    Object.assign(handoff, { state: "preparing", reason: undefined });
    this.record({ soldier: key, type: "handoff", data: { state: "preparing handoff", retry: true } }, session);
    void this.askHandoff(session, handoff, true);
  }

  /** SES-4 `e`: as accept, with the owner's edited summary. */
  async editHandoff(key: string, summary: string): Promise<{ session: string }> {
    if (typeof summary !== "string" || !summary.trim()) throw new Error("the edited handoff summary is empty");
    return this.freshAfterHandoff(key, summary.trim());
  }

  /** SES-4 `g`: the session goes on and its held messages go, in order; the soldier is asked again after 20k more. */
  keepGoing(key: string): void {
    const handoff = this.readyCard(key);
    const session = this.sessions.get(key);
    if (session) session.askAt = (session.meter?.meter.contextTokens ?? 0) + HANDOFF_AGAIN_AFTER;
    this.endHandoff(key, handoff, "kept going");
  }

  private async freshAfterHandoff(key: string, edited: string | undefined): Promise<{ session: string }> {
    const handoff = this.readyCard(key);
    const claims = this.sessions.get(key)?.write?.claims;
    handoff.accepting = true;
    try { await this.closeSession(key); } catch (error) { handoff.accepting = false; throw error; }
    const summary = edited ?? handoff.summary;
    // An open that fails keeps the summary for the soldier's next session: the one the accept asked for.
    if (summary !== undefined) this.carried.set(key, summary.replace(new RegExp(this.secrets[0]!, "gi"), REDACTED));
    // Opens and sends wait or are refused while accepting, so the session made here is the one that takes the summary.
    try { return { session: (await this.session(key, claims ? [...claims] : undefined)).id }; }
    finally { this.endHandoff(key, handoff, edited === undefined ? "accepted" : "edited"); }
  }

  /** The current session's identity and role, read from the office's own state (#94 C10). */
  held(key: string): { session: string; writer: boolean; used: boolean } | undefined {
    const session = this.sessions.get(key);
    return session && { session: session.id, writer: !!session.write, used: !!session.used };
  }

  private async session(key: string, claims?: string[], exact = false): Promise<Session> {
    this.check();
    const wanted = claims?.length ? [...claims].sort() : undefined;
    const existing = this.sessions.get(key);
    if (existing) {
      await existing.restart;
      // C6 (ARM-7): a restart waiting on the card tries again now, and a use it still can't serve gets that card.
      if (existing.trustWait) { this.restart(existing, true); await existing.restart; if (existing.trustWait) throw existing.trustWait; }
      if (existing.down) throw new Error(`channel ${key} is down; reconnect explicitly`);
      // One process has one working directory, so a session's claims are fixed when it opens.
      const held = existing.write ? [...existing.write.claims].sort() : undefined;
      if (wanted && JSON.stringify(wanted) !== JSON.stringify(held)) {
        throw new Error(held ? `${key} holds claims ${held.join(", ")}; close its session before sending other claims` : `${key} has a read-only session; close it before sending claims`);
      }
      if (exact && held && !wanted) throw new Error(`${key} holds a write session: a send to a writer needs its claims (close its session to send read-only)`);
      return existing;
    }
    const pending = this.opening.get(key);
    // A send that arrives while the first open is still making its worktree gets the same claim check.
    if (pending) { await pending; return this.session(key, claims, exact); }
    const next = this.makeSession(key, claims);
    this.opening.set(key, next);
    try { return await next; } finally { this.opening.delete(key); }
  }

  private async makeSession(key: string, claims?: string[]): Promise<Session> {
    // PO-1: no channel opens before the recovery of earlier post offices is done.
    await this.recover();
    // ARM-7: nothing opens, and no snapshot or worktree is made, while a policy file is untrusted.
    const policy = await this.trusted();
    const spec = policy.roster.soldiers.get(key);
    if (!spec) throw new Error(`unknown soldier ${key}`);
    // Hard rule: writes need the build role and a soldier the roster lets write. Nothing starts otherwise.
    if (claims?.length && (!spec.write || !spec.roles.includes("build"))) throw new Error(`${key} cannot write: claims need the build role and write access in the roster`);
    const startLines = this.admit(spec, policy.names.get(key) ?? key, !!claims?.length);
    const unopen = unopened(spec.cli);
    if (unopen) throw new Error(`${key}: ${unopen}`);
    // SI-3: the size refusal comes first, so nothing is allocated for a soldier that cannot open, and the log keeps the count and section.
    let instructions: string;
    try { instructions = buildStandingInstructions(policy.roster, spec, { readOnly: !claims?.length, names: policy.names }); }
    catch (error) {
      if (error instanceof InstructionsTooLargeError) this.record({ soldier: key, type: "refused", data: { reason: "standing instructions too large", estimate: error.estimate, limit: MAX_INSTRUCTION_TOKENS, section: `## ${key}`, message: error.message } });
      throw error;
    }
    const summary = this.carried.get(key);
    instructions = withSummary(instructions, summary);
    // Bad or overlapping claims throw here, naming the holder, before any process starts (WSP-2).
    // WSP-10: the worktree is made by harness git under the hold, and its identity is recorded as it is made.
    // C2: the checkout's `.mcp.json` and `.claude/settings.json` are checked before it is made, at the commit it will be made from.
    const base = await this.headCommit();
    await this.checkoutFiles(key, policy, base);
    const ws = claims?.length ? await openWriteSession({ cwd: this.root, soldier: key, claims, ttlMs: WRITE_LEASE_MS, git: this.sessionGit(), baseRef: base }) : undefined;
    const id = `session-${randomUUID()}`;
    let snapshot: Snapshot | undefined, tree: TreeRecord | undefined;
    let wsRepo: GitRepo | undefined;
    try {
      // PO-16: the tree's record exists before anything of the session does; one that can't be written starts nothing (PO-15).
      tree = await this.treeRecord(key, id);
      // WSP-10: the worktree's git identity is read now, before the soldier runs, and used for its audit.
      if (ws) {
        wsRepo = findRepo(ws.cwd);
        // WSP-10: one harness command here registers the worktree and trusts its metadata as made, so a change the soldier makes later is held at the audit.
        await this.harness(wsRepo).run(["rev-parse", "--git-dir"], "other");
      }
      // WSP-11: a soldier whose snapshot can't be made does not start, and never runs in the folder itself.
      if (!ws && !this.snapshots.ok) throw new Error(`${key} can't start: ${this.snapshots.reason}`);
      if (!ws && this.snapshots.ok) { await this.unheld(); snapshot = await this.openRecorded(this.snapshots.root, id, base); }
      await this.checkedFiles(key, policy, ws ? ws.cwd : snapshot!.path);
    } catch (error) {
      if (snapshot) await this.dropSnapshot(snapshot);
      if (!this.keepsTree(id)) await tree?.remove().catch(() => {}); await ws?.release(); throw error;
    }
    const cwd = ws ? ws.cwd : snapshot!.path;
    const session: Session = { spec, id, cwd, instructions, ...(snapshot ? { snapshot } : {}), ...(tree ? { tree } : {}), generation: 0, restarts: 0, crashes: [], down: false, tainted: false, restartPending: false, ...(ws ? { write: { ws, repo: wsRepo!, claims: [...claims!] } } : {}) };
    // C3: other calls wait on the opening promise; the session is published only once its lease and channel exist.
    try {
      if (ws) await this.holdLease(session);
      if (this.closed) throw new Error("post office closed while opening session");
      // #99 C8: a factory that throws synchronously rolls back too, so no claims or heartbeat stay behind.
      this.start(session);
    } catch (error) {
      session.down = true;
      // A channel that closed, or never started, leaves no tree; one whose close failed keeps its record for the sweep.
      if (await (session.channel?.close().then(() => true, () => false) ?? true)) await this.removeTree(session)?.catch(() => {});
      await this.releaseWrite(session);
      throw error;
    }
    this.sessions.set(key, session);
    this.record({ soldier: key, type: "opened", data: { session: id, cwd, ...(ws ? { branch: ws.branch, claims: session.write!.claims } : {}) } }, session);
    for (const line of startLines) this.record(line, session);
    if (summary !== undefined) { session.summary = summary; this.carried.delete(key); }
    return session;
  }

  /**
   * ARM-9: the soldier policy loaded at start decides before anything of the session is made. A bad policy refuses every
   * soldier, never falling back to the default; no entry, a `blocked` one, or claims for a soldier with no build refuse
   * this one, naming why. A start that passes returns its line, and a line naming both files where they disagree.
   */
  private admit(spec: SoldierSpec, name: string, write: boolean): OfficeEvent[] {
    const policy = this.policy;
    const resolved = policy.ok ? resolveSoldier(policy.policy, spec, { roles: spec.roles, forbidden: spec.forbidden, write: spec.write }, policy.source) : undefined;
    const noBuild = resolved?.ok && write && resolved.readOnly
      ? `${spec.key} cannot write: ${resolved.readOnlyBy === "policy" ? `the soldier policy entry ${resolved.entry.cli} ${resolved.entry.model} (${policy.source}) gives it no build` : "orchestratorDelegate.md gives it no build"}` : undefined;
    const reason = !policy.ok ? `${spec.key} can't start: ${policy.error}` : !resolved!.ok ? `${spec.key} can't start: ${resolved!.reason} (${policy.source})` : noBuild;
    if (reason !== undefined) {
      this.record({ soldier: spec.key, type: "refused", data: { reason } });
      throw new Error(reason);
    }
    if (!resolved?.ok) return [];
    return [{ soldier: spec.key, type: "soldier_policy", data: { entry: `${resolved.entry.cli} ${resolved.entry.model}`, kinds: resolved.kinds, readOnly: resolved.readOnly,
      ...(resolved.readOnlyBy ? { readOnlyBy: resolved.readOnlyBy } : {}), message: soldierStartLine(name, spec, resolved) } },
    ...resolved.notes.map((note) => ({ soldier: spec.key, type: "policy_note", data: { message: note } }))];
  }

  /**
   * PO-16: the session's tree record, written and read back before anything of the session starts. With no process
   * operations, no verified own identity or a failed write, nothing starts: the soldier is down, with one owner line.
   */
  private async treeRecord(key: string, id: string): Promise<TreeRecord> {
    const fail = async (reason: string): Promise<never> => {
      const line = containmentFailedMessage(this.names.get(key) ?? key, { reason });
      this.downSoldiers.fail(key);
      this.record({ soldier: key, type: "containment_failed", data: { down: true, message: line } });
      await this.logPending;
      throw new Error(this.logFailure ? `${line} The post office's log can't be written either: ${String(this.logFailure)}` : line);
    };
    const ops = this.ops;
    if (!ops) return fail(`no process operations on ${process.platform}, so its tree can't be recorded`);
    let self: Identity;
    try { self = await this.ownIdentity(ops); } catch (error) { return fail(`the post office's own identity can't be verified: ${message(error)}`); }
    let record: TreeRecord;
    try {
      // C1: made for this user alone, so a loose umask can't leave a folder the next start's check refuses.
      await mkdir(treesDir(this.root), { recursive: true, mode: 0o700 });
      record = await TreeRecord.create(this.root, id, self, undefined, (error) => this.record({ soldier: key, type: "tree_record", data: { listed: false, reason: String(error) } }));
    } catch (error) { return fail(`tree record not written: ${message(error)}`); }
    const back = await readFile(join(treesDir(this.root), `${id}.jsonl`), "utf8").then((text) => text.split(/\r?\n/).filter(Boolean).map(parseTreeLine), () => []);
    const first = back[0];
    if (back.length !== 1 || first?.kind !== "post-office" || first.pid !== self.pid || first.startTime !== self.startTime || first.creationTime !== self.creationTime) {
      await record.remove().catch(() => {});
      return fail("tree record not verified: it doesn't read back as written");
    }
    return record;
  }

  /** C1: the post office's own start time, probed twice and the same, before it is trusted. */
  private ownIdentity(ops: SweepOps): Promise<Identity> {
    const read = this.self ??= (async () => {
      const [first, second] = [await ops.probe(process.pid), await ops.probe(process.pid)];
      if (first === "absent" || first === "unknown" || first !== second) throw new Error(`the process check reads its start time as ${first}, then ${second}`);
      const self = typeof first === "string" ? windowsIdentity(process.pid, first) : { pid: process.pid, startTime: first };
      if (!self) throw new Error(`the process check's start time ${first} isn't a creation time`);
      return self;
    })();
    // A failed read is tried again at the next open, not kept.
    read.catch(() => { if (this.self === read) this.self = undefined; });
    return read;
  }

  /** PO-1: a turn's pending baseline needs its post office's identity at a later start, so the tree record stays with it. */
  private removeTree(session: Session): Promise<void> | undefined {
    if (this.keepsTree(session.id) || !session.tree) return undefined;
    session.treeRemoved = true;
    return session.tree.remove();
  }

  /**
   * A pending turn baseline, or any snapshot record of the session (its first, or a restart's `-r<n>`, kept, unremoved
   * or left by an open that failed), is judged at a later start by the tree record's office line.
   */
  private keepsTree(id: string): boolean {
    if (existsSync(join(turnsDir(this.root), `${id}.json`))) return true;
    let names: string[] = [];
    try { names = readdirSync(snapshotsDir(this.root)); } catch { /* no records */ }
    return names.some((name) => name === `${id}.json` || (name.startsWith(`${id}-r`) && /^\d+\.json$/.test(name.slice(id.length + 2))));
  }

  /** WSP-11: a snapshot with its record: the path before it is made, its git folder and HEAD once it is, for a later start. */
  private async openRecorded(root: string, sessionId: string, ref?: string): Promise<Snapshot> {
    const file = join(snapshotsDir(this.root), `${sessionId}.json`);
    // The snapshot root goes in the record too: a later start finds it even after SHADOW_ARMY_SNAPSHOTS changed.
    await writeAtomic(file, JSON.stringify({ path: join(snapshotSubfolder(root, this.root), sessionId), root }));
    const snapshot = await openSnapshot({ root, folder: this.root, sessionId, repo: this.repo, git: this.harness, ...(ref ? { ref } : {}) });
    // Its git folder is recorded before the HEAD read joins it to the hold: a kill between them leaves a made snapshot's
    // record, which a later start removes as the hold's own, worktree entry included, rather than as one never made.
    await writeAtomic(file, JSON.stringify({ path: snapshot.path, root, gitDir: snapshot.gitDir }));
    // The HEAD it was made at, so a later start can report a commit made in it (WSP-11); left out when it can't be read.
    const head = await this.harness({ gitDir: snapshot.gitDir, workTree: snapshot.path, commonDir: snapshot.commonDir }).run(["rev-parse", "HEAD"], "guard");
    await writeAtomic(file, JSON.stringify({ path: snapshot.path, root, gitDir: snapshot.gitDir, ...(head.code === 0 ? { head: head.stdout.trim() } : {}) }));
    return snapshot;
  }

  /** PO-15's checks bound to identity: a probe that can't tell counts a named process as still running; an end is `endIdentity`. */
  private processOps(ops: SweepOps, named: readonly Identity[], signal?: AbortSignal): ProcessOps {
    return {
      startTimeOf: async (pid) => {
        // Review 310 C1: a probe the close cut short can't tell either, and ends nothing. Review 312 C1: the close's signal
        // reaches the probe itself, which ends its helper (Windows: its PowerShell).
        const now = await this.unlessAborted(ops.probe(pid, signal).catch(() => "unknown" as const), signal) ?? "unknown";
        if (now === "absent") return undefined;
        if (now !== "unknown") return now;
        const one = named.find((each) => each.pid === pid);
        return one ? one.creationTime ?? one.startTime : undefined;
      },
      end: async (processes) => { for (const one of processes) if (!signal?.aborted) await ops.endIdentity(one, false).catch(() => "declined"); },
    };
  }

  /** PO-15: the processes of the session's tree record that still run, with their command lines; `"unknown"` when none was recorded. */
  private async leftovers(session: Session, signal?: AbortSignal): Promise<Leftover[] | "unknown"> {
    const ops = this.ops;
    const lines = (await this.unlessAborted(readTrees(this.root).catch(() => []), signal) ?? []).find((tree) => tree.id === session.id)?.lines ?? [];
    const named: Leftover[] = lines.flatMap((line) => "pid" in line && line.kind !== "post-office"
      ? [{ pid: line.pid, startTime: line.startTime, ...(line.creationTime === undefined ? {} : { creationTime: line.creationTime }), command: "" }] : []);
    if (!ops || named.length === 0) return "unknown";
    const left = await stillRunning(this.processOps(ops, named, signal), named);
    return Promise.all(left.map(async (one) => ({ ...one, command: (await this.unlessAborted(ops.commandOf?.(one.pid, signal).catch(() => undefined) ?? Promise.resolve(undefined), signal)) ?? "" })));
  }

  /**
   * PO-15 (C5): a failed containment's guard stays open while a process the tree record names still runs. Review 309 C1: a
   * listing still in flight (one a stop's budget let go of) can name a process after a read of the record, so each read waits
   * for the listings in flight, and once the processes read have ended the record is read again, until a read names none
   * still running: `"ended"`. With none named at all, or the wait cut short by the session's close, the tree's state is
   * unknown: `"cut-short"`. Review 310 C1: the close cuts short the listing wait, the record's reread and the process wait.
   */
  private async holdContained(session: Session, signal: AbortSignal): Promise<"ended" | "cut-short"> {
    const ops = this.ops;
    for (let held: "ended" | "cut-short" = "ended"; held === "ended" && ops;) {
      if (!(await this.listingsSettled(session, signal))) return "cut-short";
      const left = await this.leftovers(session, signal);
      if (signal.aborted) return "cut-short";
      if (left !== "unknown" && left.length === 0) return "ended";
      held = await holdGuardOpen(left, this.processOps(ops, left === "unknown" ? [] : left, signal), { wait: async (ms) => { await this.unlessAborted(ops.wait(ms), signal); }, signal });
    }
    return "cut-short";
  }

  /** Review 309 C1: waits for each tree listing in flight, those it starts too; false once `signal` aborts first. */
  private async listingsSettled(session: Session, signal: AbortSignal): Promise<boolean> {
    while (session.listings?.size && !signal.aborted) await this.unlessAborted(Promise.all(session.listings), signal);
    return !signal.aborted;
  }

  /** Review 310 C1: `work`'s result, or undefined once `signal` aborts first; `work` itself runs on. */
  private unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!signal) return work;
    if (signal.aborted) { work.catch(() => {}); return Promise.resolve(undefined); }
    let cancel = (): void => {};
    const aborted = new Promise<undefined>((done) => { cancel = () => done(undefined); signal.addEventListener("abort", cancel, { once: true }); });
    return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", cancel));
  }

  /**
   * Review 183 C1: the failure was the launcher refused before spawn, and no process the tree record names still runs,
   * so the owner's reconnect or close is not held on descendants. Still down, and never restarted by itself.
   */
  private async nothingStarted(session: Session): Promise<boolean> {
    if (session.launcherChanged === undefined || !this.ops) return false;
    const left = await this.leftovers(session);
    return left === "unknown" || left.length === 0;
  }

  /**
   * PO-11: the guardian, as the channel names it once started, appended to the tree's record once per channel. A write
   * that fails takes the soldier down with one owner line (PO-15), and its turn sends nothing.
   */
  private async identify(session: Session): Promise<void> {
    const guardian = session.channel?.guardian;
    if (session.identified || !guardian || !session.tree) return;
    try {
      await session.tree.add({ kind: "guardian", pid: guardian.pid, startTime: guardian.startTime, ...(guardian.creationTime === undefined ? {} : { creationTime: guardian.creationTime }) });
      session.identified = true;
    } catch (error) {
      const key = session.spec.key, line = containmentFailedMessage(this.names.get(key) ?? key, { reason: `tree record not written: ${message(error)}` });
      session.down = true;
      this.downSoldiers.fail(key);
      this.record({ soldier: key, type: "containment_failed", data: { down: true, message: line } });
      await this.logPending;
      throw new Error(line);
    }
  }

  /**
   * PO-11: the tree's processes as the channel lists them go into its record; an incomplete listing is logged and its last
   * verified ones kept. Returns the processes recorded, or `undefined` with no listing; `complete` is false for an incomplete one,
   * and `unsupported` is set where the platform's driver cannot list at all (review 296 C1). A CLI that never started has no
   * tree, so none (review 298 C2): its turn goes to the channel, whose send reports the launch failure itself. Review 296 C2:
   * a listing that comes back after `budget` aborted is still recorded, for containment's recovery, but returns none (the hold
   * has let go); once the record is being removed, nothing writes it again.
   */
  private listTree(session: Session, budget?: AbortSignal): Promise<Listing | undefined> {
    const run = this.listTreeOnce(session, budget), listings = session.listings ??= new Set();
    const settled: Promise<void> = run.then(() => undefined, () => undefined).finally(() => listings.delete(settled));
    listings.add(settled);
    return run;
  }

  private async listTreeOnce(session: Session, budget?: AbortSignal): Promise<Listing | undefined> {
    const channel = session.channel, tree = session.tree;
    if (!channel?.list || !tree) return undefined;
    const listed = await channel.list().catch((error: unknown) => ({ status: "incomplete" as const, reason: `the channel's listing failed: ${message(error)}`, lastVerified: [] as Identity[] }));
    if (listed.status === "ended" || session.treeRemoved) return undefined;
    if (listed.status === "incomplete") this.record({ soldier: session.spec.key, type: "tree_record", data: { listed: false, reason: listed.reason } }, session);
    if (listed.status === "incomplete" && !listed.lastVerified.length && NOT_STARTED.test(listed.reason)) return undefined;
    const processes = listed.status === "listed" ? listed.processes : listed.lastVerified;
    await tree.listing(processes);
    if (budget?.aborted) return undefined;
    if (listed.status === "incomplete" && listed.reason === CANNOT_LIST) return { processes, complete: false, unsupported: true };
    return { processes, complete: listed.status === "listed" };
  }

  /** PO-10 (review 282 C2): a listing waited for only until `budget` aborts; then none. */
  private async listWithin(session: Session, budget?: AbortSignal): Promise<Listing | undefined> {
    if (budget?.aborted) return undefined;
    const listing = this.listTree(session, budget).catch(() => undefined);
    if (!budget) return listing;
    let cancel = (): void => {};
    const expired = new Promise<undefined>((done) => { cancel = () => done(undefined); if (budget.aborted) cancel(); else budget.addEventListener("abort", cancel, { once: true }); });
    try { return await Promise.race([listing, expired]); } finally { budget.removeEventListener("abort", cancel); }
  }

  /**
   * Review 282 C1: a listing tried again while it is incomplete (a loaded host's supervisor can time out), at most `LIST_TRIES`
   * times while the session is up, a session's first turn too. `undefined` with no listing (none at all, or the CLI's process
   * has ended). Review 296 C1: only a driver that says it cannot list at all (`CANNOT_LIST`) is not tried again, whatever the
   * session's history: its turns have no process hold. Review 298 C3: with `untilStop` (a turn's start listing, whose turn a
   * stop interrupts unsent) no try and no wait for one starts once the owner's stop is in: the stop waits only for the listing
   * in flight, then the turn end's one listing.
   */
  private async listComplete(session: Session, untilStop = false): Promise<Listing | undefined> {
    let listed: Listing | undefined;
    for (let tries = 0; tries < LIST_TRIES && !session.down; tries++) {
      if (tries && untilStop && session.stopRequested) break;
      if (tries) await new Promise((done) => setTimeout(done, this.options.backgroundPollMs ?? BACKGROUND_POLL_MS));
      if (tries && untilStop && session.stopRequested) break;
      listed = await this.listTree(session).catch((error: unknown) => {
        this.record({ soldier: session.spec.key, type: "tree_record", data: { listed: false, reason: message(error) } }, session);
        return { processes: [], complete: false };
      });
      if (!listed || listed.complete || listed.unsupported) return listed;
    }
    return listed;
  }

  /**
   * PO-8, CH-8 (review 282 C4): `fresh` less the session services the channel's configuration declares, and the helpers its
   * table names for a server already running; those join `session.services`, kept running and never held or ended by s.
   * A process whose command line can't be read is the turn's work. Review 296 C2: each read gets the stop's `budget`, which
   * ends its helper (Windows: its PowerShell) when the budget runs out.
   */
  private async withoutServices(session: Session, fresh: readonly Identity[], budget?: AbortSignal): Promise<Identity[]> {
    const ops = this.ops, channel = session.channel;
    if (!fresh.length || !ops?.commandOf || !channel?.services || budget?.aborted) return [...fresh];
    const declared = await channel.services().catch(() => []);
    if (!declared.length) return [...fresh];
    const services = session.services ??= new Set(), servers = (session.serverNames ??= new Set());
    const lines = await Promise.all(fresh.map((one) => ops.commandOf!(one.pid, budget).catch(() => undefined)));
    // Each server first, so a helper it starts in the same listing is known as its own.
    fresh.forEach((one, at) => { const server = declared.find((each) => servesAs(each, lines[at], false, ops.platform)); if (server) { services.add(identityKey(one)); servers.add(server.name); } });
    fresh.forEach((one, at) => { if (declared.some((each) => servers.has(each.name) && servesAs(each, lines[at], true, ops.platform))) services.add(identityKey(one)); });
    return fresh.filter((one) => !services.has(identityKey(one)));
  }

  /**
   * PO-8: past its end event, a turn stays open, and its guard with it, while a background task claude reported with
   * `task_started` has had no `task_notification`, or while a process that joined the tree during the turn still runs:
   * one listed at the end and not at the turn's start (`started`), or one that joins while it is held, whether or not claude
   * reports a task then (review 282 C5). A session service is never the turn's work: one in the tree at the turn's start, or
   * one the channel's configuration declares (C4). Meanwhile the tree is listed again at each poll, so a process the work starts is recorded (PO-11). A
   * process is known by its whole identity, so a reused pid is a new process, never the service that had it. A process
   * leaves the hold only when a complete listing no longer has it. After `treeNoticeMs` the owner is told once that s
   * stops them; nothing ends them by itself. The hold ends when the last task reports and the last process exits, the
   * CLI's process ends, the session closes or the owner's stop has been answered for each task and has ended each
   * process within PO-10's 10 s; only the last returns a line, naming each task claude did not stop, and those stay open,
   * so the soldier's next turn waits for them. A process the stop could not end takes the session down (C3).
   */
  private async holdForTasks(session: Session, atEnd: Listing | undefined, started?: readonly Identity[]): Promise<string | undefined> {
    const tasks = session.tasks ??= new Set(), work = session.treeWork = new Map<string, Identity>();
    const before = new Set(started?.map(identityKey));
    // Without complete listings at the turn's start and end, nothing tells the turn's processes from its session services (C1 handles that before).
    if (started && atEnd?.complete) for (const one of await this.withoutServices(session, atEnd.processes.filter((each) => !before.has(identityKey(each))))) work.set(identityKey(one), one);
    // Review 220: past the owner's stop, the hold lasts until the channel's stop has answered for each task (claude's stop_task).
    const working = (): boolean => tasks.size > 0 || session.followUp === true || work.size > 0;
    const taskOpen = (): boolean => (tasks.size > 0 || session.followUp === true) && (!session.stopRequested || session.answering === true);
    let unended: Identity[] = [];
    // endTasks drops `work` from the session when the CLI's process ends or the session closes, so a listing still in flight changes nothing.
    const mine = (): boolean => session.treeWork === work;
    const open = (): boolean => taskOpen() || (work.size > 0 && unended.length === 0 && mine());
    // Review 215 C1: the CLI's process may end, clearing the work, before this hold begins; its turn is still not completed.
    if (!working()) return this.lostLine(session);
    const known = new Set([...before, ...(atEnd?.processes ?? []).map(identityKey)]), joined: Identity[] = [...work.values()];
    const poll = this.options.backgroundPollMs ?? BACKGROUND_POLL_MS, noticeAt = performance.now() + (this.options.treeNoticeMs ?? TREE_NOTICE_MS);
    const key = session.spec.key, plural = (n: number): string => `${n} process${n === 1 ? "" : "es"}`;
    const running = (): Record<string, unknown> => work.size ? { line: `◐ ${plural(work.size)} still running` } : {};
    let noticed = false, ended = 0, held = work.size > 0, stopAt: number | undefined;
    const sent = new Set<string>();
    this.record({ soldier: key, type: "background_work", data: { tasks: [...tasks], processes: [...work.values()], ...running() } }, session);
    session.holding = true;
    // Review 314 C1, C2: a stop that cut a poll short gets one more pass at once, under PO-10's budget, before the hold lets go.
    let cut = false;
    try {
      while (open() || (cut && mine())) {
        const again = cut;
        cut = false;
        if (!again) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<void>((done) => { session.settle = done; timer = setTimeout(done, poll); });
          clearTimeout(timer);
          session.settle = undefined;
          if (!open()) break;
        }
        // Review 309 C2: a poll's listing wait and command-line reads begun before the stop is answered are cut short once it
        // is (the stop wakes the hold through `settle`), so PO-10's budget starts then, not when they end. Each command-line
        // read's helper is ended; the listing's runs on and is recorded (296 C2). A listing cut short gives none; a command
        // line cut short can't be read, so its process is the turn's work.
        const stopCut = new AbortController();
        session.settle = () => { if (session.stopRequested && !session.answering) stopCut.abort(); };
        // MSG-9: the owner's stop ends each process the turn started, once its tasks' stop has been answered. Review 314 C1:
        // after a cut, a hold with no process left lists once more, so a process that joined before the stop is still ended.
        let budget: AbortSignal | undefined;
        if (session.stopRequested && !session.answering && (work.size || again)) {
          const ops = this.ops;
          stopAt ??= performance.now();
          // PO-10's limit (review 282 C2): each end and listing gets what is left of the 10 s from the first end, and is
          // cancelled when it runs out; a process still listed then is reported, and the hold lets go.
          const left = stopAt + STOP_END_MS - performance.now();
          if (!ops || left <= 0) { unended = [...work.values()]; break; }
          budget = AbortSignal.timeout(Math.ceil(left));
          for (const [id, one] of work) {
            if (budget.aborted) break;
            sent.add(id);
            await ops.endIdentity(one, false, budget).catch(() => "declined");
          }
        }
        const listed = await this.listWithin(session, budget ?? stopCut.signal);
        if (!mine()) break;
        const exited: Identity[] = [];
        if (listed?.complete) {
          const now = new Set(listed.processes.map(identityKey));
          for (const [id, one] of [...work]) if (!now.has(id)) { work.delete(id); exited.push(one); if (sent.has(id)) ended++; }
        }
        const fresh = (listed?.processes ?? []).filter((one) => !known.has(identityKey(one)));
        for (const one of fresh) { known.add(identityKey(one)); joined.push(one); }
        // C5: a process that joins while claude's task is open is held for its own lifetime, past the task's end and its follow-up.
        for (const one of await this.withoutServices(session, fresh, budget ?? stopCut.signal)) { work.set(identityKey(one), one); held = true; }
        cut = !budget && stopCut.signal.aborted;
        // The line is the whole running count, so a process that exits mid-hold lowers it too; a listing with no change records nothing.
        if (fresh.length || exited.length) this.record({ soldier: key, type: "background_work", data: { tasks: [...tasks], processes: fresh, ...(exited.length ? { exited } : {}), ...running() } }, session);
        if (!noticed && work.size && performance.now() >= noticeAt) {
          noticed = true;
          const limit = this.options.treeNoticeMs ?? TREE_NOTICE_MS, after = limit >= 60_000 ? `${Math.round(limit / 60_000)} min` : `${Math.round(limit / 1_000)} s`;
          this.record({ soldier: key, type: "notice", data: { kind: "background_processes", message: `${key}: ${plural(work.size)} the turn started ${work.size === 1 ? "is" : "are"} still running after ${after}; s stops ${work.size === 1 ? "it" : "them"}` } }, session);
        }
      }
    } finally {
      session.holding = false;
      session.settle = undefined;
    }
    this.record({ soldier: key, type: "background_work", data: { ended: true, joined } }, session);
    const one = unended.length === 1, pids = unended.map((each) => each.pid).join(", ");
    if (unended.length) {
      // Review 282 C3: the process stays this turn's. The CLI's whole tree is closed (PO-1), and containment's recovery keeps
      // this turn's guard open while a process the tree record names still runs, so its writes land in no later guard.
      session.containmentFailed = session.down = true;
      this.record({ soldier: key, type: "down", data: { reason: `${plural(unended.length)} the stopped turn started could not be ended (pid ${pids}), so the session was closed to end ${one ? "it" : "them"}`, processes: unended } }, session);
      // The close's `closed` event must not report them again as work the CLI's process took with it.
      if (mine()) session.treeWork = undefined;
      await session.channel?.close().catch(() => undefined);
    }
    // Review 296 C3: the close above can lose claude's open tasks too; the line still names the processes left running.
    const lost = this.lostLine(session, unended.length ? `${plural(unended.length)} the turn started could not be ended (pid ${pids}), so the session was closed to end ${one ? "it" : "them"}` : undefined);
    if (lost) return lost;
    // The adapter's interrupt reaches no follow-up turn (it has no turn of its own then), so that turn runs on and the next
    // turn waits for its result, as for an open task.
    // Review 220 C1, C2: the line names each task claude did not stop, with the adapter's reason.
    const asked = [...session.stopAsked ?? []];
    session.stopAsked = undefined;
    if (tasks.size) {
      const open = [...tasks], one = open.length === 1, why = open.flatMap((id) => session.refusedTasks?.get(id) ?? []);
      return `background task${one ? "" : "s"} ${open.join(", ")} ${one ? "was" : "were"} still running when the turn was stopped${why.length ? ` (${why.join("; ")})` : ""}; `
        + `${one ? "it" : "they"} may still change files, and the soldier's next turn waits for ${one ? "it" : "them"}; nothing is applied`;
    }
    if (session.followUp) return "the turn was stopped during the turn claude took after its background work; that turn can't be stopped yet, "
      + "so it may still change files, and the soldier's next turn waits for it; nothing is applied";
    const parts = [
      ...(asked.length && session.stopRequested ? [`claude stopped background task${asked.length === 1 ? "" : "s"} ${asked.join(", ")} (stop_task)`] : []),
      ...(unended.length ? [`${plural(unended.length)} it started could not be ended (pid ${pids}), so the session was closed to end ${one ? "it" : "them"}`]
        : ended && session.stopRequested ? [`${plural(ended)} it started ${ended === 1 ? "was" : "were"} ended`]
          : held && session.stopRequested ? ["the processes it started had already exited"] : []),
    ];
    return parts.length ? `the turn was stopped, and ${parts.join(", and ")}; nothing is applied` : undefined;
  }

  /** PO-8: the line for work the CLI's process took with it, once; `undefined` when none was lost. */
  private lostLine(session: Session, also?: string): string | undefined {
    const lost = session.lostWork;
    session.lostWork = undefined;
    return lost && `the CLI's process ended before ${lost}${also ? `, and ${also}` : ""}; nothing is applied`;
  }

  /** PO-8: the CLI's process ended or the session closed, so no reported task is left running; a waiting hold ends, its turn interrupted. */
  private endTasks(session: Session): void {
    // From the turn's end event on, before its hold begins too (self-review P2).
    const open = [...session.tasks ?? []];
    if (session.active && open.length) session.lostWork = `background task${open.length === 1 ? "" : "s"} ${open.join(", ")} reported`;
    else if (session.active && session.followUp) session.lostWork = "the turn claude took after its background work ended";
    else if (session.active && session.treeWork?.size) session.lostWork = `${session.treeWork.size} process${session.treeWork.size === 1 ? "" : "es"} the turn started had exited`;
    session.treeWork?.clear();
    session.treeWork = undefined;
    session.followUp = false;
    session.tasks?.clear();
    // A new process may reuse a task id.
    session.reportedTasks?.clear();
    session.refusedTasks?.clear();
    session.settle?.();
  }

  /** WSP-2: the lease must hold while the session is open, so keep renewing it until release. Owner, pid and claims name it: no two live leases overlap. */
  private async holdLease(session: Session): Promise<void> {
    const write = session.write!;
    const locks = new Locks(join(this.root, ".shadow"));
    const claims = JSON.stringify([...write.ws.claims].sort());
    const lease = (await locks.list()).filter((held) => held.owner === session.spec.key && held.pid === process.pid && JSON.stringify([...held.claims].sort()) === claims).at(-1);
    if (lease) write.lease = { locks, id: lease.id };
    write.heartbeat = setInterval(() => { void this.renewLease(session); }, WRITE_LEASE_MS / 3);
    write.heartbeat.unref?.();
  }

  /** False once the lease could not be renewed: the files may have changed hands, so nothing more is eligible. */
  private async renewLease(session: Session): Promise<boolean> {
    const write = session.write;
    if (!write) return true;
    const kept = write.lease && !write.leaseLost ? await write.lease.locks.renew(write.lease.id, WRITE_LEASE_MS).catch(() => false) : false;
    if (!kept) write.leaseLost = true;
    return kept;
  }

  private async releaseWrite(session: Session): Promise<void> {
    clearInterval(session.write?.heartbeat);
    await session.write?.ws.release();
  }

  private start(session: Session): void {
    const generation = ++session.generation;
    session.restartPending = false;
    session.identified = false;
    // SES-2: a new process reports its conversation's context afresh, even a resumed one (CH-9), so only the window is kept.
    const window = session.meter?.meter.contextWindow;
    session.meter = { meter: window === undefined ? {} : { contextWindow: window }, ids: [] };
    // SES-4: a keep going was for the conversation that ends here; the new one meets the line afresh.
    session.askAt = undefined;
    session.frameId = session.streamId = undefined;
    // ARM-9: the CLI's environment carries no `SHADOW_POLICY`; a test's factory passes it on with the rest of the options.
    const make = session.spec.cli === "codex" || session.spec.cli === "grok" ? this.vendorFactories[session.spec.cli] : this.factory;
    // CH-9: each CLI's own resume (claude `--resume`, codex `thread/resume`, grok `session/load`), only for the CLI whose id it is.
    const resuming = session.resume?.cli === session.spec.cli ? session.resume : undefined;
    // SES-4 (review 318 C3): only a fresh start begins a new conversation; a resume continues the one before.
    if (!resuming) session.conversation = (session.conversation ?? 0) + 1;
    const resume = !resuming ? {} : resuming.cli === "codex" ? { resumeThreadId: resuming.id } : { resumeSessionId: resuming.id };
    session.channel = make(withSoldierEnvironment({ ...resume, cwd: session.cwd, model: session.spec.model, autonomy: session.spec.autonomy, instructions: session.instructions,
      onEvent: (event: ChannelEvent) => {
        if (generation !== session.generation) return;
        this.recordNative(session, event);
        // Review 278 C2: a frame names the request its usage event, right after it, reports on.
        // Only claude's conversation frames (those with `parent_tool_use_id`) name one: a synthetic frame between a frame and its
        // usage event, such as `model_changed`, leaves it.
        if (event.type === "raw" && typeof event.data === "object" && event.data !== null && "parent_tool_use_id" in event.data) session.frameId = claudeRequest(session, event.data);
        session.meter = trackAfter(session.meter!, event, event.type === "raw" || event.type === "usage" ? session.frameId : undefined);
        if (event.type === "usage") this.lineReached(session);
        const task = taskFrame(event);
        if (task) {
          // A duplicate notification changes nothing; one before its start (out of order) keeps that start from opening the task.
          const tasks = session.tasks ??= new Set(), reported = session.reportedTasks ??= new Set();
          if (task.subtype === "task_started" && !reported.has(task.id)) tasks.add(task.id);
          if (task.subtype === "task_notification" && !reported.has(task.id)) {
            // Review 215 C2: an open task that ended by itself past its turn's end event gets claude's follow-up turn, which the
            // hold waits for. One that ends within the turn reports inside it, and a stopped one gets none (s6 probe).
            const status = String((frameOf(event) as { status?: unknown }).status);
            if (tasks.has(task.id) && (session.pastEnd || !session.active) && !["stopped", "killed"].includes(status)) session.followUp = true;
            reported.add(task.id); tasks.delete(task.id); session.refusedTasks?.delete(task.id); session.settle?.();
          }
        }
        // Review 220 C2: the adapter's report naming a task its stop_task did not stop, for the owner's stop line.
        const refused = event.type === "error" ? (event.data as { task?: unknown; message?: unknown } | undefined) : undefined;
        if (typeof refused?.task === "string" && session.tasks?.has(refused.task)) {
          (session.refusedTasks ??= new Map()).set(refused.task, String(refused.message));
          session.settle?.();
        }
        // That follow-up turn's end event: claude's `result` whose origin is the task notification (the adapter ends no turn on it).
        const frame = frameOf(event) as { type?: unknown; origin?: { kind?: unknown } } | undefined;
        if (frame?.type === "result" && frame.origin?.kind === "task-notification") { session.followUp = false; session.settle?.(); }
        if (event.type === "closed") this.endTasks(session);
        if (event.type === "error" && (event.data as { kind?: string } | undefined)?.kind === "login_needed") session.loginNeeded = true;
        if (event.type === "retry") this.record({ soldier: session.spec.key, type: "notice", data: { kind: "retry", message: retryMessage(session.spec.key, session.spec.cli, event.data as RetryNotice) } }, session);
        if (event.type === "closed") {
          // CH-9: claude's session, codex's thread or grok's session is what a restart resumes; a refused resume leaves the next one fresh.
          const native = event.data as { sessionId?: unknown; resumeFailed?: unknown } | undefined;
          const cli = session.spec.cli;
          const refused = native?.resumeFailed === true;
          if (refused) session.resume = undefined;
          else if (typeof native?.sessionId === "string" && (cli === "claude" || cli === "codex" || cli === "grok")) session.resume = { cli, id: native.sessionId };
          if ((event.data as { containmentStopped?: boolean })?.containmentStopped === false) {
            session.containmentFailed = true;
            session.down = true;
            const said = (event.data as { reason?: { message?: string } }).reason?.message;
            if (launcherChanged(said)) session.launcherChanged = said;
            this.record({ soldier: session.spec.key, type: "down", data: { reason: session.launcherChanged ?? "native descendants could not be confirmed stopped; inspect before reconnecting" } }, session);
            return;
          }
          if (this.closed || session.down) return;
          // #111 C3: an old, silent or managed-refused CLI fails the same way every time, so it is down, never restarted.
          if ((event.data as { refusedStart?: boolean })?.refusedStart === true) {
            session.down = true;
            this.record({ soldier: session.spec.key, type: "down", data: { reason: "the CLI refused to start (see its error); fix that, then reconnect" } }, session);
            return;
          }
          // PO-1: a login needed never restarts the channel; the soldier waits for the owner to log in and reconnect.
          if (session.loginNeeded) {
            session.down = true;
            this.record({ soldier: session.spec.key, type: "down", data: { reason: "log in: the CLI needs a login; reconnect after logging in" } }, session);
            return;
          }
          // Review 318 C1: a refused resume is no crash; the soldier starts a fresh conversation at once, and the owner is told.
          if (refused) {
            session.resumeRefused = true;
            this.record({ soldier: session.spec.key, type: "notice", data: { kind: "resume_failed", message: `${session.spec.key}: its CLI could not resume the conversation, so it starts a fresh one without it` } }, session);
          } else if (!session.restartPending) {
            // A close while a restart is already pending is the same crash.
            // C5: the window starts at the first crash still counted, so older crashes drop out as time passes.
            const now = Date.now();
            session.crashes = [...session.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
          }
          session.restartPending = true;
          if (!session.active) this.restart(session);
        }
      },
    }));
    // PO-7: a session opened, restarted or reconnected while the backlog is full starts with its output unread.
    if (this.backlogFull) session.channel.pause?.();
  }

  /** `waited`: the restart already served its delay and waits on the trust card (C6); it goes straight to the fresh open. */
  private restart(session: Session, waited = false): void {
    if (session.restart || this.closed || session.down || !session.restartPending) return;
    session.restart = (async () => {
      const fresh = session.resumeRefused === true;
      session.resumeRefused = undefined;
      if (!waited) {
        await session.channel?.close();
        if (this.closed || session.down) return;
        const delays = this.options.restartDelaysMs ?? RESTART_DELAYS_MS;
        if (!fresh && session.crashes.length > delays.length) {
          session.down = true;
          this.record({ soldier: session.spec.key, type: "down", data: { reason: `${session.crashes.length} crashes within 10 minutes; reconnect explicitly` } }, session);
          return;
        }
        // PO-1: wait 1, 5, then 30 seconds before each restart; closing the session ends the wait.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, fresh ? 0 : delays[session.crashes.length - 1] ?? 0);
          session.wake = () => { clearTimeout(timer); resolve(); };
        });
        session.wake = undefined;
        if (this.closed || session.down) return;
        session.restarts = session.crashes.length;
      }
      session.trustWait = undefined;
      for (;;) {
        const accepts = this.accepts;
        try { await this.reopen(session); } catch (error) {
          if (!(error instanceof TrustNeeded) && !(error instanceof GateFailed)) throw error;
          // F5: an acceptance made while this gate ran may cover the card it met, and no trust() call will restart it again.
          if (error instanceof TrustNeeded && accepts !== this.accepts && !this.closed && !session.down) continue;
          // C6: the card itself is kept for the next owner use; nothing of the old generation serves it. F6: so is a gate that failed.
          session.trustWait = error;
          const key = session.spec.key, why = error instanceof TrustNeeded ? TRUST_WAIT : `${error.message}; the next use tries again`;
          this.record({ soldier: key, type: "trust_wait", data: { line: `${this.names.get(key) ?? key} not restarted: ${why}` } }, session);
        }
        break;
      }
    })().catch(async (error: unknown) => {
      session.down = true;
      this.record({ soldier: session.spec.key, type: "down", data: { reason: String(error) } }, session);
      // F3: a restart that fails after the gate (a revoked role, a lost lease, instructions too large) frees its claims.
      await this.releaseWrite(session).catch(() => {});
    }).finally(() => {
      session.restart = undefined;
      if (session.restartPending && !session.trustWait && !session.active && !session.down && !this.closed) this.restart(session);
    });
  }

  /**
   * A restart is a fresh open (PO-1, ARM-7): the trust gate, then the roster as accepted now decides again whether the
   * soldier may open and write (#143 C3), then the new checkout's `.mcp.json` is checked (C2). A fresh start's old snapshot
   * goes first, so none stays open while the card waits; revoked write access releases the claims and leaves it down.
   * CH-9 (review 280 C3, 318 C4): a conversation resumed by id keeps the snapshot it ran in and its instructions (SI-4),
   * so that snapshot stays open while a card waits; `closeSession` and `open` still remove it.
   */
  private async reopen(session: Session): Promise<void> {
    const key = session.spec.key;
    // WSP-11: a fresh session gets a fresh snapshot; the old one's writes were reported when its turn's guard closed.
    const dropOld = async () => {
      if (!session.snapshot || !this.snapshots.ok) return;
      if (!await this.dropSnapshot(session.snapshot, session)) throw new Error(`the old snapshot ${session.snapshot.path} could not be removed; reconnect explicitly`);
      // Removed, so no longer this session's: a failed open below leaves nothing for reconnect to remove again.
      session.snapshot = undefined;
    };
    if (session.resume && !session.write && !session.snapshot) session.resume = undefined;
    if (!session.resume) await dropOld();
    const policy = await this.trusted().catch((error: unknown) => {
      throw error instanceof TrustNeeded ? error : new GateFailed(error instanceof Error ? error.message : String(error));
    });
    // F2: the roster this gate accepted, not the shared one, which another open's gate may replace during the awaits below.
    const spec = policy.roster.soldiers.get(key);
    const refused = !spec ? `${key} is no longer in the roster`
      : unopened(spec.cli) ? `${key}: ${unopened(spec.cli)}`
      : session.write && (!spec.write || !spec.roles.includes("build")) ? `${key} cannot write any more: claims need the build role and write access in the roster` : undefined;
    if (refused) throw new Error(`${refused}; reconnect`);
    for (const line of this.admit(spec!, policy.names.get(key) ?? key, !!session.write)) this.record(line, session);
    if (session.write && !(await this.renewLease(session))) throw new Error("the claims lease was lost, so the files may have changed hands; reconnect to start fresh");
    // A soldier the accepted roster moved to another CLI starts a fresh conversation.
    if (session.resume && session.resume.cli !== spec!.cli) { session.resume = undefined; await dropOld(); }
    const resumed = session.resume !== undefined;
    session.spec = spec!;
    if (!resumed) session.instructions = withSummary(buildStandingInstructions(policy.roster, spec!, { readOnly: !session.write, names: policy.names }), session.summary);
    if (session.write || resumed) await this.checkedFiles(key, policy, session.cwd);
    else {
      if (!this.snapshots.ok) throw new Error(`${key} can't start: ${this.snapshots.reason}`);
      const base = await this.headCommit();
      await this.checkoutFiles(key, policy, base);
      await this.unheld();
      session.snapshot = await this.openRecorded(this.snapshots.root, `${session.id}-r${session.restarts}`, base);
      session.cwd = session.snapshot.path;
      try { await this.checkedFiles(key, policy, session.cwd); } catch (error) {
        if (await this.dropSnapshot(session.snapshot, session)) session.snapshot = undefined;
        throw error;
      }
    }
    // C3: shutdown is checked again just before the start.
    if (this.closed || session.down) return;
    this.start(session);
    this.record({ soldier: key, type: "restarted", data: { attempt: session.restarts, replayed: false, resumed } }, session);
  }

  async send(key: string, text: string, options: TurnOptions = {}): Promise<TurnResult> {
    this.check();
    if (!text.trim()) throw new Error("message is empty");
    // SES-4, MSG-3: a message to a soldier whose handoff is open waits for the owner's choice, then goes in order.
    const next = this.handoffs.has(key) || this.draining.has(key) ? await this.heldForHandoff(key) : () => {};
    // MSG-9 (review 307 C2): a turn that ended stopped leaves the rest of the queue held for the owner.
    let stopped = false;
    try {
      const session = await this.session(key, options.claims, options.exact);
      const result = await this.turn(session, text);
      // Review 311 C1: a CLI exit or a login is interrupted too, but only the owner's stop holds the rest (MSG-3).
      stopped = result.status === "interrupted" && session.ownerStop === true;
      return result;
    } finally { next(stopped); }
  }

  private async turn(session: Session, text: string): Promise<TurnResult> {
    const key = session.spec.key;
    if (session.active) throw new Error(`${key} already has a running turn`);
    // #90 C7: the turn is reserved before the first await, so a parallel send sees it and is refused,
    // and an interrupt during the lease renewal is kept for run().
    session.stopRequested = session.ownerStop = false;
    // Review 219 C1: a channel a stop resumed while no turn ran reads no new turn into a full backlog.
    session.stopping = session.stopRead = false;
    this.pauseIfFull(session);
    // PO-8: work an earlier process took with it was that turn's, never this one's (review 215 self-review).
    session.lostWork = undefined;
    session.pastEnd = false;
    session.used = true;
    const next = (async () => {
      // WSP-2: fail closed before the brief goes out when the claims may have changed hands.
      if (!(await this.renewLease(session))) await this.leaseLostDown(session);
      // A copied credential in a brief must never enter a soldier's stdin/context either.
      return this.run(session, text.replace(new RegExp(this.secrets[0]!, "gi"), REDACTED));
    })();
    session.active = next;
    try { return await next; } finally {
      session.active = undefined;
      // Review 226 C1: every way a turn ends (a throw, a lost lease, a restart) ends its stop too.
      session.stopRead = true;
      if (session.stopping) { session.stopping = false; this.pauseIfFull(session); }
      // C29: a send that ended before its opening could account for a held gap (a lost lease) reports it unmarked now.
      this.releaseHeldGap(session.id);
      if (session.restartPending) this.restart(session);
    }
  }

  /** WSP-2: a lease known lost before the turn's opening takes the session down and refuses the send; nothing is opened. */
  private async leaseLostDown(session: Session): Promise<never> {
    session.down = true;
    await session.channel?.close();
    const reason = "the claims lease was lost, so the files may have changed hands; reconnect to start fresh";
    this.record({ soldier: session.spec.key, type: "down", data: { reason } }, session);
    throw new Error(`${session.spec.key}: ${reason}`);
  }

  private async run(session: Session, text: string): Promise<TurnResult> {
    // C2 (PO-5, M1-AC4): the turn's opening record is written, after everything before it, before the soldier gets the message.
    await this.logPending;
    // C28: the turn's own preparation is done before its opening, so only the delivery follows its last path check.
    // Both checks run even after transport failure/cancellation. M2 extends this native result
    // boundary to actual background jobs; persistent session services must survive ordinary turns.
    // A write session has no read-only snapshot to guard: the claim audit takes its place.
    // WSP-11: a read-only turn begins with its snapshot's HEAD, ignore rules and audited hashes; its writes are found against them.
    let startFailure: string | undefined;
    if (session.snapshot) {
      session.turnStart = await beginTurn(session.snapshot!, this.harness).catch((error: unknown) => { startFailure = String(error); return undefined; });
    }
    session.guardBase = await this.exclusive(() => this.guardState()).catch((error: unknown) => { startFailure ??= String(error); return undefined; });
    // Nothing is sent without both baselines: a turn the guard can't cover never runs.
    if (startFailure) session.stopRequested = true;
    // WSP-2 (C31): a lease that could not be renewed since the last turn may have changed hands: no opening is written.
    if (!(await this.renewLease(session))) { session.guardBase = undefined; await this.leaseLostDown(session); }
    this.openingWrites.add(session.id);
    const opened = await this.logs.write(session.id, { soldier: session.spec.key, type: "turn_started", data: { text }, time: new Date().toISOString() }).finally(() => this.openingWrites.delete(session.id));
    const held = this.heldGaps.get(session.id);
    this.heldGaps.delete(session.id);
    const reported = this.refusalsReported.delete(session.id);
    if (held) this.reportGap(session.id, held, !opened.written);
    // A refusal inside a gap already reported (a standalone open's, C26) still gets its one refused line.
    else if (!opened.written && !reported) this.reportGap(session.id, opened.error ?? new Error("unknown error"), true);
    if (!opened.written) {
      session.guardBase = undefined;
      throw new Error(`message not sent: the session log could not record the turn's start (${String(redact(opened.error?.message ?? "unknown error", this.secrets))})`);
    }
    // PO-1: the baseline, under the turn's own ID, is on disk whole before anything is sent. It is written after the
    // opening, so a turn refused before that (a lost lease, a failed opening) leaves no baseline behind.
    const turnFile = join(turnsDir(this.root), `${session.id}.json`), turnId = randomUUID();
    let baselineWritten = false;
    if (session.guardBase) {
      try {
        await writeAtomic(turnFile, JSON.stringify({ turn: turnId, soldier: session.spec.key, time: new Date().toISOString(), base: stateToJson(session.guardBase) }));
        baselineWritten = true;
      } catch (error) {
        startFailure ??= `the turn's baseline could not be written: ${String(error)}`;
        session.stopRequested = true;
        this.record({ soldier: session.spec.key, type: "turn_baseline", data: { written: false, reason: String(error) } }, session);
      }
    }
    // WSP-10: an office that stops with a turn open leaves the next one the state trusted before it, not the state it finds.
    await this.hold?.setTurnOpen(++this.openTurns > 0).catch((error: unknown) => { startFailure ??= `the hold could not mark the turn open: ${String(error)}`; session.stopRequested = true; });
    // PO-11: the guardian goes into the tree's record before the channel's first turn; a failed write sends nothing.
    if (!session.stopRequested) await this.identify(session).catch((error: unknown) => { startFailure ??= message(error); session.stopRequested = true; });
    // PO-8: what runs in the tree as the turn starts is the session's services; a process that joins after it is the turn's work.
    // The CLI's own start (codex's and grok's handshake) is not the turn's: the start list waits for it (review 282 C6).
    await session.channel?.started?.().catch(() => undefined);
    const startList = session.stopRequested ? undefined : await this.listComplete(session, true);
    const started = startList?.complete ? startList.processes : undefined;
    // Review 282 C1: without a complete start listing nothing tells the turn's processes from the session's services, so nothing is sent.
    const unlisted = startList && !startList.complete && !startList.unsupported
      ? "the CLI's process tree could not be listed before the turn, so what the turn starts could not be told from its session services; nothing was sent" : undefined;
    let result: TurnResult;
    try {
      this.check();
      if (session.write?.leaseLost) {
        // C2: lost while the opening was written (the renewal above passed): the claims may now be someone else's, so nothing reaches the CLI; a fresh open claims them again.
        session.down = true;
        await session.channel!.close();
        result = { status: "failed", text: "", refusal: false, error: { kind: "other", message: "the claims lease was lost before this turn, so nothing was sent; reconnect to claim the files again" } };
      } else if (session.stopRequested) result = { status: "interrupted", text: "", refusal: false };
      else if (unlisted) result = { status: "interrupted", text: "", refusal: false, error: { kind: "other", message: unlisted } };
      else result = await session.channel!.send(text);
    } catch (error) {
      result = { status: "failed", text: "", refusal: false, error: { kind: "transport", message: String(error) } };
    }
    session.pastEnd = true;
    // A stream that ended without closing its block still has its fragments, and unfinished tool input, logged whole.
    this.flushBlocks(session, true);
    if (result.status === "completed") session.loginNeeded = false;
    else if (result.error?.kind === "login_needed") session.loginNeeded = true;
    const atEnd = started ? await this.listComplete(session)
      : await this.listTree(session).catch((error: unknown) => { this.record({ soldier: session.spec.key, type: "tree_record", data: { listed: false, reason: message(error) } }, session); return undefined; });
    // Review 282 C1: with no complete listing after the turn either, its processes can't be told from the services. The turn is
    // interrupted and the CLI's tree closed; containment's recovery below keeps the guard open while a process it named runs.
    let unowned: string | undefined;
    if (started && atEnd && !atEnd.complete && !session.down) {
      unowned = "the CLI's process tree could not be listed after the turn, so what the turn started could not be told from its session services; the session was closed to end them";
      session.containmentFailed = session.down = true;
      this.record({ soldier: session.spec.key, type: "down", data: { reason: unowned } }, session);
      await session.channel?.close().catch(() => undefined);
    }
    // PO-8: the turn is not over at its end event while a background task claude reported still runs; its guard stays open.
    const stopped = unowned ?? await this.holdForTasks(session, atEnd, started);
    // Review 219 C1: the stopped turn's end has been read; while the backlog is still full, its channel waits for the drain.
    session.stopRead = true;
    if (session.stopping) { session.stopping = false; this.pauseIfFull(session); }
    if (stopped) result = { ...result, status: "interrupted", error: { kind: result.error?.kind ?? "other", message: result.error ? `${result.error.message}\n${stopped}` : stopped } };
    // PO-15 (C5): while a process the failed containment named still runs, the guard stays open; with none named it is cut
    // short, and the turn says what it can't cover. Either way the turn is interrupted (PO-8) and nothing it did is applied.
    // Review 183 C1: a launcher refused before spawn started nothing, so nothing is held and the turn names the restart.
    let containment: string | undefined;
    if (session.containmentFailed) {
      const unstarted = await this.nothingStarted(session);
      const hold = session.guardHold = new AbortController();
      // Review 310 C1: a close that began during the failed teardown, before this hold, cuts it short too.
      if (session.closeAsked) hold.abort();
      const held = unstarted ? "ended" : await this.holdContained(session, hold.signal);
      session.guardHold = undefined;
      containment = unstarted ? `${session.launcherChanged}; nothing is applied` : held === "ended"
        ? "containment failed during the turn; the processes it named have stopped; nothing is applied"
        : "containment failed during the turn; processes the CLI started may still be running, and what they change won't be on the turn's attribution card; nothing is applied";
      result = { ...result, status: "interrupted", error: { kind: result.error?.kind ?? "transport", message: result.error ? `${result.error.message}\n${containment}` : containment } };
      this.record({ soldier: session.spec.key, type: "containment_turn", data: { ended: held === "ended", line: containment } }, session);
    }
    const changes: string[] = startFailure ? [`checkout guard could not start: ${startFailure}`] : [];
    const start = session.turnStart;
    session.turnStart = undefined;
    // C6: true only once the baseline was compared with the state now; a failed or held comparison keeps the turn pending.
    let compared = false;
    try {
      // The baseline is read and cleared under the lock, so an apply queued ahead of this guard still carries into it (W12-3).
      if (session.guardBase) changes.push(...await this.exclusive(async () => {
        const base = session.guardBase;
        session.guardBase = undefined;
        if (!base) return [];
        const found = diffState(base, await this.guardState());
        compared = true;
        return found;
      }));
    } catch (error) { changes.push(`checkout guard could not complete: ${String(error)}`); }
    // PO-1: the baseline goes only once the turn's guard outcome is on disk under its ID. If it can't be, or the comparison
    // never ran (C6), the baseline stays as evidence for the next start, and the session goes down so no later turn writes over it.
    if (baselineWritten && !compared) changes.push(`the turn's guard comparison did not run, so its baseline is kept at ${turnFile}`);
    else if (baselineWritten) {
      try {
        await completeTurn(this.root, { turn: turnId, session: session.id, soldier: session.spec.key, changes });
        await unlink(turnFile).catch(() => {});
      } catch (error) { changes.push(`the turn's completion could not be recorded, so its baseline is kept at ${turnFile}: ${String(error)}`); }
    }
    await this.hold?.setTurnOpen(--this.openTurns > 0).catch((error: unknown) => { changes.push(`the hold could not mark the turn closed: ${String(error)}`); });
    // WSP-11: the snapshot's writes are a read-violation, reported, then discarded before its next turn.
    // A failed guard keeps them instead, as the partial work its line names.
    if (session.snapshot && start) {
      try {
        const violation = await findWrites(session.snapshot, start, this.harness);
        if (violation) {
          const lines = [...violation.files.map((file) => `read-only snapshot: wrote ${file}`), ...(violation.head ? [`read-only snapshot: HEAD moved from ${violation.head.from} to ${violation.head.to}`] : [])];
          this.record({ soldier: session.spec.key, type: "read_violation", data: { ...violation, cwd: session.cwd } }, session);
          if (changes.length) changes.push(...lines);
          else { await this.logPending; await discardWrites(session.snapshot, start, this.harness); }
        }
      } catch (error) { changes.push(`read-only snapshot could not be checked or put back: ${String(error)}`); }
    }
    await this.renewLease(session);
    // The audit runs once, after the turn and the guard, also for a failed or cut-short turn (WSP-2).
    let write: WriteOutcome | undefined;
    if (session.write) {
      await this.renewLease(session);
      try { write = await this.audit(session, result, changes); }
      catch (error) { changes.push(`claim audit could not complete: ${String(error)}`); }
    }
    if (changes.length) {
      session.tainted = true;
      session.down = true;
      await session.channel!.close();
      const guard = `${session.write ? "checkout guard failed; nothing is applied" : "read-only guard failed"}; partial work is retained at ${session.cwd}: ${changes.join("; ")}`;
      // PO-8: the CLI's own error keeps its kind and words; the guard failure follows it. A containment failure's turn stays
      // interrupted (C5), and its line stays ahead of the guard's in the error and the write's reason.
      result = { ...result, status: containment ? "interrupted" : "failed", error: result.error ? { ...result.error, message: `${result.error.message}\n${guard}` } : { kind: "other", message: guard } };
      if (write) write = { ...write, applicable: false, reason: containment ? `${containment}; ${changes.join("; ")}` : changes.join("; ") };
    } else if (write && containment) write = { ...write, applicable: false, reason: containment };
    const tip = session.write?.tip;
    if (session.write && write) session.write.tip = write.tip;
    // M1-AC28: only a completed turn that passed the guard and the audit reaches the owner's folder, and only its own
    // audited delta, `start..tip`, as resolved at the audit.
    let failure: string | undefined;
    if (write?.applicable) {
      const audited = write;
      const apply = await this.exclusive(async (): Promise<ApplyResult> => {
        const others = [...this.sessions.values()].filter((other) => other !== session && other.guardBase);
        let before: RepoState | undefined;
        try { before = others.length ? await this.guardState() : undefined; }
        catch (error) { return { applied: false, reason: `the folder's state could not be read before applying: ${String(error)}`, clashes: [] }; }
        const applied = await applyAudited(this.officeGit.run, audited);
        // #94 C14: a patch folder that could not be removed is left on disk, so the turn says so; the apply's own outcome stands.
        if (applied.cleanup) failure = [failure, `the apply's cleanup failed: ${applied.cleanup}`].filter(Boolean).join("; ");
        // W12-3: Shadow Army's own apply is no change in another running turn's checkout guard; anything else still is.
        // #92 C6: the folder has changed by now, so a failed carry (or a hold) is reported, never thrown; it only leaves the
        // other running turns' guards naming these paths (they fail closed).
        if (before && applied.applied && applied.files.length) {
          try { await carryApply(this.guardRun, others, before, await this.guardState(), applied.files, audited.tip!); }
          catch (error) { failure = [failure, `other running turns' guards were not moved past this apply: ${message(error)}`].filter(Boolean).join("; "); }
        }
        return applied;
      });
      write = { ...write, apply };
    }
    // W12-1: a turn that moved the branch but did not reach the folder (not applicable, or its apply refused: C1) leaves
    // work the owner never got. A later turn's apply would carry it in, so the session goes down, as after a guard
    // failure; reconnecting starts a fresh worktree.
    // #92 C6: once files reached the owner's folder, no later failure (an observer, the log) hides which.
    // #94 C15: nor which files a failed rollback may have left changed (`left`).
    const applied = !!write?.apply && (write.apply.applied ? write.apply.files.length > 0 : !!write.apply.left?.length);
    const afterApply = (error: unknown) => {
      if (!applied) throw error;
      failure = [failure, `the post office failed after the apply: ${message(error)}`].filter(Boolean).join("; ");
    };
    if (write && !write.apply?.applied && write.tip && write.tip !== tip && !session.down) {
      session.down = true;
      write = { ...write, reason: `${write.reason ?? write.apply?.reason ?? "the apply was refused"}; the session is down so a later turn cannot carry this work in; reconnect to start fresh` };
      try {
        await session.channel!.close();
        this.record({ soldier: session.spec.key, type: "down", data: { reason: write.reason } }, session);
      } catch (error) { afterApply(error); }
    }
    if (write) result = { ...result, write };
    result = { ...result, summary: result.text.split(/\r?\n/).slice(0, 5).join("\n") };
    try {
      this.record({ soldier: session.spec.key, type: "guard", data: { changes, cwd: session.cwd } }, session);
      if (write) this.record({ soldier: session.spec.key, type: "audit", data: { ...write, diff: undefined } }, session);
      this.record({ soldier: session.spec.key, type: "delivery", data: { state: result.status === "completed" ? "answered" : "interrupted", result } }, session);
      await this.logPending;
    } catch (error) { afterApply(error); }
    if (this.logFailure) {
      if (!applied) throw this.logFailure;
      failure = [failure, `post office log failed: ${this.logFailure.message}`].filter(Boolean).join("; ");
    }
    if (failure) result = { ...result, logFailure: failure };
    return redact(result, this.secrets) as TurnResult;
  }

  /** v1's claim audit: revert edits outside the claims, commit the rest on the soldier's branch, and hand B4 the audited diff. */
  private async audit(session: Session, result: TurnResult, guardChanges: string[]): Promise<WriteOutcome> {
    const info = await session.write!.ws.finish(`${session.spec.key}: turn`);
    // WSP-10: the worktree's git identity recorded at open and the audit's timeout policy; immutable IDs at the audit
    // boundary: the apply and its record use these, never the branch name.
    const start = session.write!.tip ?? info.base;
    let tip: string | undefined, diff = "";
    if (info.commit) {
      const full = await this.harness(session.write!.repo).run(["rev-parse", "-q", "--verify", `${info.commit}^{commit}`], "guard");
      if (full.code !== 0 || !full.stdout.trim()) throw new Error(`the audited commit ${info.commit} could not be resolved: ${full.stderr.trim() || `exit ${full.code}`}`);
      tip = full.stdout.trim();
      const result = await this.harness(session.write!.repo).run(["diff", start, tip], "guard");
      if (result.code !== 0) throw new Error(`git diff of the audited commit failed: ${result.stderr.trim() || `exit ${result.code}`}`);
      diff = result.stdout;
    }
    let reason: string | undefined;
    if (guardChanges.length) reason = guardChanges.join("; ");
    else if (result.status !== "completed") reason = `the turn ${result.status}; its claimed work stays on ${info.branch}`;
    else if (info.leaseLost || session.write!.leaseLost) reason = "the claims lease was lost, so the files may have changed hands";
    // The branch holds earlier turns' commits too: only a tip this turn moved is this turn's change.
    else if (!tip || tip === start) reason = "the soldier changed nothing";
    return { worktree: info.path, branch: info.branch, base: info.base, commit: info.commit, ...(tip ? { tip } : {}), start, claims: info.claims, inScope: info.inScope, outOfScope: info.outOfScope,
      reverted: info.reverted, leaseLost: info.leaseLost || !!session.write!.leaseLost, uncommittedIgnored: info.uncommittedIgnored, diff, applicable: !reason, ...(reason ? { reason } : {}) };
  }

  async interrupt(key: string): Promise<void> {
    this.check();
    const session = this.sessions.get(key);
    if (!session) throw new Error(`no open session for ${key}`);
    if (session.active) {
      session.stopRequested = session.answering = session.ownerStop = true;
      // Review 226 C1: a stop that lands after the stopped end was read (containment, write finalize still running) has none to wait for.
      // Review 235 C1: a late stop with a background task still open resumes the channel below to read the stop_task answer,
      // so it sets the flag too, and the turn's end pauses the channel again.
      if (!session.stopRead || session.tasks?.size) session.stopping = true;
      // Review 220: the tasks the channel's stop covers (claude's stop_task); one it did not stop is reported before it returns.
      session.stopAsked = new Set(session.tasks);
      session.refusedTasks?.clear();
    }
    // PO-7: a stopped turn's end must be read, or claude's 30 s stop timer takes the paused channel for a crash. That one
    // channel reads on while the backlog stays full, until its turn settles; the next drain resumes the rest.
    // Review 226 C1: a stop after that end was read (the turn's guard and audit still running) has nothing to read, so the channel
    // stays paused, unless a background task is still open: its stop_task answer has to be read.
    if (this.backlogFull && !(session.active && session.stopRead && !session.tasks?.size)) session.channel?.resume?.();
    try { await session.channel?.interrupt(); } finally {
      // PO-8: a turn held for background work ends once the stop is answered; its line names each task not stopped.
      session.answering = false;
      if (session.holding) session.settle?.();
    }
  }

  async approval(key: string, requestId: string, response: unknown): Promise<void> {
    this.check();
    if (new RegExp(this.secrets[0]!, "i").test(JSON.stringify({ requestId, response }))) throw new Error("Monarch credential cannot be forwarded to a soldier");
    const session = this.sessions.get(key);
    if (!session) throw new Error(`no open session for ${key}`);
    await session.channel!.respondApproval(requestId, response);
  }

  /** `only`: close the session only while it is still that one, so a caller never closes a session another request opened. */
  async closeSession(key: string, only?: string): Promise<void> {
    await this.opening.get(key)?.catch(() => {});
    const session = this.sessions.get(key);
    if (!session || (only !== undefined && session.id !== only)) return;
    // A card whose session a reconnect replaced goes with the soldier's close too.
    if (this.handoffs.has(key) && !this.handoffs.get(key)!.accepting) this.dropHandoff(key, "its session closed before you chose");
    // Review 311 C3: an explicit close settles every waiting send, a brief in flight or not; a handoff choice's close keeps them.
    if (!this.handoffs.get(key)?.accepting) this.dropQueue(key, "its session closed while the message was held");
    session.down = true;
    session.wake?.();
    session.closeAsked = true;
    session.guardHold?.abort();
    let failure: string | undefined;
    try { await session.channel?.close(); } catch (error) {
      session.containmentFailed = true;
      failure = error instanceof Error ? error.message : String(error);
    }
    // PO-8: a held turn's guard closes only once the tree's teardown has its outcome (#139 C1).
    this.endTasks(session);
    await session.active?.catch(() => {});
    await session.restart;
    if (session.containmentFailed && (failure !== undefined || !await this.nothingStarted(session))) {
      // PO-15: the tree record stays for the next start's sweep (PO-16), and the soldier stays down.
      const leftovers = await this.leftovers(session);
      this.downSoldiers.fail(key, leftovers === "unknown" ? [] : leftovers);
      this.record({ soldier: key, type: "containment_failed", data: { message: containmentFailedMessage(this.names.get(key) ?? key, failure ? { reason: failure } : { leftovers }) } }, session);
      throw new Error(`native descendants for ${key} were not confirmed stopped`);
    }
    await this.releaseWrite(session);
    // WSP-11: the snapshot goes with its session. A tainted one keeps the partial work its guard line names.
    const retained = !session.snapshot || session.tainted || !await this.dropSnapshot(session.snapshot, session);
    // PO-16: the tree has ended, so its entry goes, unless a turn's baseline or the snapshot's record stays (PO-1, C6): a later
    // start judges those by this record's office line. A failed removal is logged; the next sweep finds an empty tree.
    await this.removeTree(session)?.catch((error: unknown) => this.record({ soldier: key, type: "tree_record", data: { removed: false, reason: String(error) } }, session));
    this.record({ soldier: key, type: "session_closed", data: { cwd: session.cwd, retained } }, session);
    // C19/C20: a gap no send claimed, or the close record's own, is reported with its soldier before the session goes.
    await this.settleLogs(session);
    if (this.sessions.get(key) === session) this.sessions.delete(key);
  }

  /**
   * WSP-11: removes this session's snapshot alone, by `git worktree remove` on its own path (never a repository-wide prune), and
   * checks the result. The intent is logged before and the outcome after, so a later start can find an unfinished removal.
   */
  private async dropSnapshot(snapshot: Snapshot | undefined, session?: Session, root = this.snapshots.ok ? this.snapshots.root : undefined): Promise<boolean> {
    if (!snapshot || !root) return false;
    const note = (data: Record<string, unknown>) => this.record({ ...(session ? { soldier: session.spec.key } : {}), type: "snapshot", data: { path: snapshot.path, ...data } }, session);
    try {
      const real = realish(snapshot.path);
      if (lstatSync(snapshot.path, { throwIfNoEntry: false })?.isSymbolicLink() || real === realish(root) || !within(realish(root), real)) throw new Error(`refusing to remove ${snapshot.path}: not a folder inside ${root}`);
      note({ removing: true });
      await this.logPending;
      const result = await this.officeGit.run(["worktree", "remove", "--force", snapshot.path], "snapshot");
      if (result.code !== 0) throw new Error(`git worktree remove failed: ${result.stderr.trim() || `exit ${result.code}`}`);
      try {
        if (readdirSync(snapshot.subfolder).every((name) => name === FOLDER_FILE)) { rmSync(join(snapshot.subfolder, FOLDER_FILE), { force: true }); rmdirSync(snapshot.subfolder); }
      } catch { /* not there, or not empty */ }
      note({ removed: true });
      // Its record goes once the removal is logged, so a later start doesn't recover it again (WSP-11).
      await this.logPending;
      await unlink(join(snapshotsDir(this.root), `${basename(snapshot.path)}.json`)).catch(() => {});
      return true;
    } catch (error) {
      note({ removed: false, reason: String(error) });
      return false;
    }
  }

  /** Runs `fn` alone among applies and checkout-guard captures. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.applying.then(fn);
    this.applying = next.then(() => {}, () => {});
    return next;
  }

  /**
   * PO-7: while the event writer's backlog is full, every open channel stops reading its soldier's output; once drained,
   * each reads on. Only a change acts, so a repeated call does nothing. A channel without `pause` is skipped, and a
   * closing or crashed one (down, or awaiting its restart) is never paused: its CLI must not block on a full pipe. Nor is
   * one whose stopped turn is still settling; it is paused once that turn settles.
   */
  backlog(full: boolean): void {
    if (full === this.backlogFull) return;
    this.backlogFull = full;
    for (const session of this.sessions.values()) {
      if (!full) session.channel?.resume?.();
      else this.pauseIfFull(session);
    }
  }

  /** PO-7: pauses a channel while the backlog is full, unless it is closing, crashed or reading a stopped turn's end (review 219 C2). */
  private pauseIfFull(session: Session): void {
    if (this.backlogFull && !this.closed && !session.down && !session.restartPending && !session.stopping) session.channel?.pause?.();
  }

  /** Appends a record to post-office.jsonl through the office's one writer, redacted, without an event to the caller. */
  logRecord(record: Record<string, unknown>): void {
    const { type, ...rest } = record;
    this.record({ type: String(type), data: record.data ?? rest }, undefined, true);
  }

  refused(): void { this.record({ type: "command_refused", data: { reason: "wrong or missing Monarch credential" } }); }

  /** PO-7: the shutdown's reason, which tells the owner's logout from Claude Code ending and from a lapsed lease. */
  leaseEnded(session: string, reason: LeaseEndReason): void {
    this.record({ type: "lease_ended", data: { session, reason } });
  }

  /** PO-7: the shutdown's reason and time, in the office's log and in each soldier's, and as one event. */
  shutdownStarted(reason: ShutdownReason): void {
    const data = { reason, at: new Date().toISOString() };
    this.record({ type: "shutdown", data });
    for (const session of this.sessions.values()) this.record({ soldier: session.spec.key, type: "shutdown", data }, session, true);
  }

  /** PO-7: the lease's start, each long step and each refusal go to the redacting log; renewals are never logged one by one. */
  leaseRecord(record: LeaseRecord): void { this.record(record); }

  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      this.closed = true;
      await this.recovery?.catch(() => {});
      await Promise.allSettled(this.opening.values());
      const ended = await Promise.allSettled([...this.sessions.keys()].map((key) => this.closeSession(key)));
      for (const key of [...this.handoffs.keys()]) this.dropHandoff(key, "the post office closed");
      for (const key of [...this.draining.keys()]) this.dropQueue(key, "the post office closed");
      await this.logPending;
      // C19: a gap no send claimed is reported unmarked before the office ends.
      for (const [name, error] of this.heldGaps) this.reportGap(name, error, false);
      this.heldGaps.clear();
      this.record({ type: "closed", data: { retained: true } });
      await this.logPending;
      const failed = ended.filter((item): item is PromiseRejectedResult => item.status === "rejected");
      if (failed.length) throw new AggregateError(failed.map((item) => item.reason), "some native sessions could not be closed");
    })();
  }
}
