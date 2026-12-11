// ARM-7's trust store: the hashes the owner accepted for a folder's own policy files, kept per repository in
// `~/.shadow-army/trust/`, never in the folder. Nothing here shows the card; it hashes, compares and records.
import type { BigIntStats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { z } from "zod";
import type { FolderFacts } from "./snapshot.js";
import { SOLDIER_POLICY } from "./trustRows.js";
import { aclFacts } from "./winAcl.js";

// Claude Code's project settings are policy too: `claude -p` runs their hooks (and `statusLine`, `apiKeyHelper`) with no
// trust dialog. Named with `/` on every platform, so the record's keys are the same; `join` makes the Windows path.
// `.claude/settings.local.json` is left out (review 294 C2): git ignores it, so it never reaches a soldier's worktree or
// snapshot, and the Monarch's own Claude Code rewrites it on every "don't ask again", which would only bring the card back.
export const POLICY_FILES = ["shadow.config.json", "orchestratorDelegate.md", "rules.md", "agent.md", ".mcp.json", ".claude/settings.json"] as const;
export type PolicyFile = (typeof POLICY_FILES)[number];
/** What the store accepts hashes for: the folder's policy files, and from M2 the soldier policy (ARM-9), which is never `gone`. */
export type TrustName = PolicyFile | typeof SOLDIER_POLICY;

export interface PolicyFileRead { name: PolicyFile; bytes: Buffer; hash: string }
export interface Untrusted { name: TrustName; status: "new" | "changed" | "gone"; hash: string | null }
export interface McpServer { name: string; target: string }

export interface TrustDeps {
  /** The user's home directory. Injected so that tests never touch the real one. */
  home: string;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
  /** Test seams: the file operations a commit uses, a pause before each attempt's commit, and the lock wait. */
  io?: Partial<TrustIo>;
  beforeCommit?: (attempt: number) => Promise<void>;
  lockWaitMs?: number;
  /** The owner and write facts of existing store paths, in the order given. Defaults to the platform's own check. */
  inspect?: StoreInspector;
  /** The passwd and group files' text, for the POSIX check's private group. Defaults to `/etc/passwd` and `/etc/group`; null: unreadable. */
  accounts?: () => Promise<AccountDb | null>;
  /** One path's POSIX ACL, as `getfacl -n` prints it; null: none offered. Defaults to running `getfacl` on Linux. */
  acls?: (path: string) => Promise<string | null>;
}
/** May answer later: the Windows check runs PowerShell, and the gate awaits it rather than block the event loop. */
export type StoreInspector = (paths: string[]) => FolderFacts[] | Promise<FolderFacts[]>;

/**
 * The store failed its owner, ACL or link check, or the check couldn't run. Nothing in it counts as consent, and the
 * caller shows this reason; it is never the same as "no record".
 */
export class TrustStoreUnsafe extends Error {
  readonly code = "ETRUSTSTORE";
}
const realIo = { link, readFile, rename, rm, writeFile };
type TrustIo = typeof realIo;

/** The one hash format the store writes: `sha256()`'s lower-case hex digest. Anything else in a record is not a hash it made. */
const HASH = /^[0-9a-f]{64}$/;
const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);

// Hashes are read loosely and sorted by `readAccepted` and `readWorktrees` afterwards, so one hand-edited entry costs only itself: a record
// is not thrown away whole for it, and no entry that isn't a real hash is ever kept as consent.
const recordSchema = z.object({
  version: z.literal(1),
  commonDir: z.string(),
  accepted: z.record(z.string(), z.unknown()),
  worktrees: z.record(z.string(), z.unknown()),
});
type Hashes<T> = { value: T; dropped: number };
/** `accepted` as the store writes it: policy file name to a list of hashes. A non-list value, or a non-hash in a list, is dropped. */
function readAccepted(value: Record<string, unknown>): Hashes<Record<string, string[]>> {
  let dropped = 0;
  const entries = Object.entries(value).map(([name, list]): [string, string[]] => {
    const items = Array.isArray(list) ? list : [];
    const kept = items.filter(isHash);
    dropped += (Array.isArray(list) ? items.length : 1) - kept.length;
    return [name, kept];
  });
  return { value: Object.fromEntries(entries.filter(([, kept]) => kept.length > 0)), dropped };
}
/** `worktrees` as the store writes it: working tree to its last-trusted hash per file. A non-hash is dropped (a file's absence asks nothing: it runs no code). */
function readWorktrees(value: Record<string, unknown>): Hashes<Record<string, Record<string, string>>> {
  let dropped = 0;
  const trees: [string, Record<string, string>][] = [];
  for (const [tree, list] of Object.entries(value)) {
    if (list === null || typeof list !== "object" || Array.isArray(list)) { dropped++; continue; }
    const files = Object.entries(list);
    const kept = files.filter((file): file is [string, string] => isHash(file[1]));
    dropped += files.length - kept.length;
    trees.push([tree, Object.fromEntries(kept)]);
  }
  return { value: Object.fromEntries(trees), dropped };
}
export interface TrustRecord {
  version: 1;
  commonDir: string;
  accepted: Record<string, string[]>;
  worktrees: Record<string, Record<string, string>>;
}

export const MAX_ATTEMPTS = 5;
export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Reads each policy file once, at its path under the folder, and hashes those same bytes. Absent files are left out,
 * and so is a `.claude` settings file when `.claude` is not a folder (ENOTDIR): Claude Code reads nothing there either.
 */
export async function readPolicyFiles(folder: string): Promise<PolicyFileRead[]> {
  const read: PolicyFileRead[] = [];
  for (const name of POLICY_FILES) {
    let bytes: Buffer;
    try { bytes = await readFile(join(folder, name)); } catch (error) {
      if (code(error) === "ENOENT" || code(error) === "ENOTDIR") continue;
      throw error;
    }
    read.push({ name, bytes, hash: sha256(bytes) });
  }
  return read;
}

/** The servers a `.mcp.json` declares, each with its command line or its URL. Unparseable bytes declare none. */
export function mcpServers(bytes: Buffer | string): McpServer[] {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString()); } catch { return []; }
  const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.entries(servers as Record<string, unknown>).map(([name, value]) => {
    const server = (value ?? {}) as { command?: unknown; args?: unknown; url?: unknown };
    if (typeof server.url === "string") return { name, target: server.url };
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    return { name, target: [typeof server.command === "string" ? server.command : "", ...args].join(" ").trim() };
  });
}

/** The repository's common git directory, as `git rev-parse` prints it, lower-cased on Windows (as WSP-11's mark). */
export async function gitCommonDir(folder: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const { stdout } = await execa("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder });
  return normalizeCommonDir(stdout, platform);
}

export function normalizeCommonDir(path: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = path.replace(/\r?\n$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function recordPath(home: string, commonDir: string): string {
  return join(home, ".shadow-army", "trust", `${sha256(Buffer.from(commonDir, "utf8")).slice(0, 12)}.json`);
}
interface Loaded { record: TrustRecord | null; raw: string | null }

/** What one gate has already checked: each path's identity when it passed. A path whose identity differs is checked again. */
type Gate = Map<string, string>;
const identityOf = (info: BigIntStats) => [info.dev, info.ino, info.uid, info.gid, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");

/**
 * Gates every read and write of the store (C5). The home, its `.shadow-army` and `trust` folders and the record, those
 * that exist, must be plain (no symbolic link or junction; the record a file with one link), owned by the user or the
 * system, and open to no other user's writes. The lock and temp files live in the checked `trust` folder, which no
 * other user can add to. Throws TrustStoreUnsafe on any failure, the check's own included; else tells if the record is there.
 *
 * The owner and ACL check can be slow (PowerShell), so one gate runs it once for a path whose identity (device, file
 * id, owner, mode, size, times; a permission change moves the change time) is the same as when it last passed. Only a
 * pass is kept, so a failure or an error is never reused, and any change to the path runs the check again.
 */
async function verifyStore(deps: TrustDeps, record: string, gate: Gate): Promise<boolean> {
  const unsafe = (why: string) => new TrustStoreUnsafe(`the trust store can't be trusted: ${why}; nothing in it counts as consent`);
  const trustDir = dirname(record);
  const present: string[] = [];
  const identity = new Map<string, string>();
  let found = false;
  for (const path of [deps.home, dirname(trustDir), trustDir, record]) {
    let info;
    try { info = await lstat(path, { bigint: true }); } catch (error) {
      if (code(error) === "ENOENT") break;
      throw unsafe(`${path} can't be checked (${describe(error)})`);
    }
    if (info.isSymbolicLink()) throw unsafe(`${path} is a link`);
    if (path === record) {
      if (!info.isFile()) throw unsafe(`${path} is not a file`);
      if (info.nlink !== 1n) throw unsafe(`${path} has ${info.nlink} hard links`);
      found = true;
    } else if (!info.isDirectory()) throw unsafe(`${path} is not a folder`);
    present.push(path);
    identity.set(path, identityOf(info));
  }
  if (present.length === 0) return false;
  const unchecked = present.filter((path) => gate.get(path) !== identity.get(path));
  if (unchecked.length === 0) return found;
  const platform = deps.platform ?? process.platform;
  const inspect = deps.inspect ?? (platform === "win32" ? (paths: string[]) => aclFacts(paths) : (paths: string[]) => posixFacts(paths, deps.accounts ?? readAccounts, deps.acls ?? ((path: string) => readAcl(path, platform))));
  let facts: FolderFacts[];
  try { facts = await inspect(unchecked); } catch (error) { throw unsafe(`the owner and permissions of ${unchecked.at(-1)} can't be checked (${describe(error)})`); }
  unchecked.forEach((path, i) => {
    if (!facts[i]) throw unsafe(`the owner and permissions of ${path} were not read`);
    if (facts[i].owner === "other") throw unsafe(`another user owns ${path}`);
    if (facts[i].writableByOthers) throw unsafe(`another user can write ${path}`);
    gate.set(path, identity.get(path) as string);
  });
  return found;
}

/** The passwd and group databases' text, as `getpwuid` and `getgrgid` would read them on a plain machine. */
export interface AccountDb { passwd: string; group: string }
export async function readAccounts(): Promise<AccountDb | null> {
  try { return { passwd: await readFile("/etc/passwd", "utf8"), group: await readFile("/etc/group", "utf8") }; } catch { return null; }
}
/**
 * Whether group `gid` is the user's own private group (the one many Linux systems give each user, with umask 002): the
 * user's primary group, which no other account has as its primary group and no other account is a member of. Its
 * write bit then lets no other user write. A user or group this can't find, as on a directory service, is not private.
 */
export function isPrivateGroup(db: AccountDb, uid: number, gid: number): boolean {
  const entries = (text: string) => text.split(/\r?\n/).map((line) => line.split(":")).filter((fields) => fields.length >= 4);
  const users = entries(db.passwd).map(([name, , id, group]) => ({ name, uid: Number(id), gid: Number(group) }));
  const me = users.find((user) => user.uid === uid);
  if (!me || me.gid !== gid) return false;
  if (users.some((user) => user.gid === gid && user.uid !== uid)) return false;
  return entries(db.group).filter((fields) => Number(fields[2]) === gid)
    .every((fields) => fields[3].split(",").every((member) => member === "" || member === me.name));
}

/** Reads one path's POSIX ACL as `getfacl -n` prints it; null when the machine has no `getfacl`, or isn't Linux (macOS is on hold). */
export async function readAcl(path: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (platform !== "linux") return null;
  try { return (await execa("getfacl", ["--absolute-names", "--numeric", "--", path], { timeout: 5_000 })).stdout; } catch (error) {
    if (code(error) === "ENOENT") return null;
    throw error;
  }
}
/**
 * The users and groups an ACL names beside the owner, owning group and others, whose access (after the mask) includes
 * write. A named line that can't be understood throws, so it never counts as "no writer". Default entries are left out:
 * they shape files made later, and the store makes its files owner-only.
 */
export function aclWriters(text: string): { kind: "user" | "group"; id: number }[] {
  const writers: { kind: "user" | "group"; id: number }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#") || line.startsWith("default:")) continue;
    if (!/^(user|group):[^:]+:/.test(line)) continue; // `user::`, `group::`, `mask::`, `other::`: the mode bits already report them
    const match = /^(user|group):(\d+):([r-][w-][x-])\s*(?:#effective:([r-][w-][x-]))?\s*$/.exec(line);
    if (!match) throw new Error(`the ACL line ${JSON.stringify(line.slice(0, 80))} can't be read`);
    if ((match[4] ?? match[3]).includes("w")) writers.push({ kind: match[1] as "user" | "group", id: Number(match[2]) });
  }
  return writers;
}

/**
 * POSIX facts of the store's paths: the owner by uid, and writable by others when another user's write bit is set (the
 * `other` bit, or the `group` bit unless the group is the owner's private group, isPrivateGroup), or the path's ACL
 * (read where `getfacl` is offered) gives another user or group write. A passwd or group file or an ACL that can't be
 * read throws: the store's safety is then unknown, which is not the same as unsafe.
 */
async function posixFacts(paths: string[], accounts: () => Promise<AccountDb | null>, acls: (path: string) => Promise<string | null>): Promise<FolderFacts[]> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("the user id is not known");
  let known: Promise<AccountDb> | undefined;
  const db = () => known ??= accounts().then((read) => { if (!read) throw new Error("the passwd and group files can't be read"); return read; });
  return Promise.all(paths.map(async (path): Promise<FolderFacts> => {
    const info = await lstat(path);
    let writable = (info.mode & 0o002) !== 0;
    if (!writable && (info.mode & 0o020) !== 0) writable = !isPrivateGroup(await db(), uid, info.gid);
    const acl = writable ? null : await acls(path);
    for (const who of acl === null ? [] : aclWriters(acl)) {
      if (writable) break;
      writable = who.kind === "user" ? who.id !== uid && who.id !== 0 : !isPrivateGroup(await db(), uid, who.id);
    }
    return { owner: info.uid === uid ? "owner" : info.uid === 0 ? "trusted" : "other", writableByOthers: writable };
  }));
}

/** Stores whose dropped-entry note was already logged (path and bytes): each load of the same store would repeat it. */
const noted = new Set<string>();

async function load(deps: TrustDeps, commonDir: string, gate: Gate): Promise<Loaded> {
  const path = recordPath(deps.home, commonDir);
  if (!await verifyStore(deps, path, gate)) return { record: null, raw: null };
  let raw: string;
  try { raw = await readFile(path, "utf8"); } catch (error) {
    if (code(error) !== "ENOENT") note(deps, `trust record ${path} can't be read (${code(error) ?? String(error)}); it counts as none`);
    return { record: null, raw: null };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    note(deps, `trust record ${path} can't be parsed; it counts as none`);
    return { record: null, raw };
  }
  const result = recordSchema.safeParse(parsed);
  if (!result.success || result.data.commonDir !== commonDir) {
    note(deps, `trust record ${path} can't be parsed; it counts as none`);
    return { record: null, raw };
  }
  const accepted = readAccepted(result.data.accepted);
  const worktrees = readWorktrees(result.data.worktrees);
  const dropped = accepted.dropped + worktrees.dropped;
  if (dropped > 0 && !noted.has(`${path}
${raw}`)) {
    if (noted.size >= 256) noted.clear();
    noted.add(`${path}
${raw}`);
    const one = dropped === 1;
    note(deps, `trust record ${path} holds ${dropped} ${one ? "entry that is not a sha-256 hash; it counts" : "entries that are not sha-256 hashes; they count"} as untrusted`);
  }
  return { record: { version: 1, commonDir: result.data.commonDir, accepted: accepted.value, worktrees: worktrees.value }, raw };
}

/** The record, or null when there is none or it can't be read or parsed. Throws TrustStoreUnsafe when the store fails its checks. */
export async function readRecord(deps: TrustDeps, commonDir: string): Promise<TrustRecord | null> {
  return (await load(deps, commonDir, new Map())).record;
}
/**
 * The files the card must show for one working tree: present files whose hash was accepted in no working tree of
 * the repository, and files last trusted in this working tree that are now gone. The soldier policy is never gone: its
 * variable unset means the shipped default, which needs no trust (ARM-9).
 */
export function untrustedFiles(record: TrustRecord | null, worktree: string, current: readonly { name: TrustName; hash: string }[]): Untrusted[] {
  const untrusted: Untrusted[] = [];
  for (const file of current) {
    const accepted = record?.accepted[file.name] ?? [];
    if (!accepted.includes(file.hash)) untrusted.push({ name: file.name, status: accepted.length > 0 ? "changed" : "new", hash: file.hash });
  }
  const present = new Set(current.map((file) => file.name));
  for (const name of POLICY_FILES) {
    if (!present.has(name) && record?.worktrees[worktree]?.[name] !== undefined) untrusted.push({ name, status: "gone", hash: null });
  }
  return untrusted;
}

/** Whether one file's bytes, as a session's snapshot or worktree holds them, were accepted anywhere in the repository. */
export function isAccepted(record: TrustRecord | null, name: TrustName, hash: string): boolean {
  return record?.accepted[name]?.includes(hash) ?? false;
}
/** `unsafe`: the store failed its owner, ACL or link check (TrustStoreUnsafe); `failed`: it couldn't be written. */
export type TrustFailure = { ok: false; kind: "unsafe" | "failed"; reason: string };
export type AcceptResult = { ok: true; record: TrustRecord; warning?: string } | TrustFailure;
export type ObserveResult = { ok: true; record: TrustRecord | null; warning?: string } | TrustFailure;
type Input = { commonDir: string; worktree: string; shown: readonly Untrusted[]; current: readonly { name: TrustName; hash: string }[] };

/**
 * Records exactly the hashes the card showed, for every working tree of the repository. `current` is this working
 * tree's present files as the card saw them; they become its last-trusted list. The record is read again just
 * before each write, merged, never stripped of another working tree's entries, and replaced by one rename of a
 * file written beside it. A rename that finds the record changed since the read retries, up to MAX_ATTEMPTS times.
 */
export async function accept(deps: TrustDeps, input: Input): Promise<AcceptResult> {
  return commit(deps, input.commonDir, (base) => merge(base, input)) as Promise<AcceptResult>;
}

/**
 * Adds to this working tree's last-trusted list the present files whose hashes are already accepted, as a check
 * with no card finds them, so a file trusted here and later deleted shows as gone. It accepts no hash and removes
 * no entry, and writes nothing when the list wouldn't change.
 */
export async function observe(deps: TrustDeps, input: Omit<Input, "shown">): Promise<ObserveResult> {
  return commit(deps, input.commonDir, (base) => {
    if (!base) return null;
    const list = { ...base.worktrees[input.worktree] };
    let changed = false;
    for (const file of input.current) {
      if (base.accepted[file.name]?.includes(file.hash) && list[file.name] !== file.hash) { list[file.name] = file.hash; changed = true; }
    }
    return changed ? { ...base, worktrees: { ...base.worktrees, [input.worktree]: list } } : null;
  });
}

function merge(base: TrustRecord | null, input: Input): TrustRecord {
  const record: TrustRecord = base
    ? { version: 1, commonDir: base.commonDir, accepted: { ...base.accepted }, worktrees: { ...base.worktrees } }
    : { version: 1, commonDir: input.commonDir, accepted: {}, worktrees: {} };
  for (const file of input.shown) {
    if (file.hash === null) continue;
    const hashes = record.accepted[file.name] ?? [];
    if (!hashes.includes(file.hash)) record.accepted[file.name] = [...hashes, file.hash];
  }
  const list: Record<string, string> = {};
  for (const file of input.current) if (record.accepted[file.name]?.includes(file.hash)) list[file.name] = file.hash;
  record.worktrees[input.worktree] = list;
  return record;
}

/** `change` returns the record to write, or null when nothing needs writing. Once the rename lands, the result is ok. */
async function commit(deps: TrustDeps, commonDir: string, change: (base: TrustRecord | null) => TrustRecord | null): Promise<ObserveResult> {
  const io: TrustIo = { ...realIo, ...deps.io };
  const path = recordPath(deps.home, commonDir);
  const failed = (error: unknown): TrustFailure => error instanceof TrustStoreUnsafe
    ? { ok: false, kind: "unsafe", reason: error.message }
    : { ok: false, kind: "failed", reason: `the trust record can't be written: ${describe(error)}` };
  // Checked before the folders are made, so mkdir never follows a link; each attempt's load checks them again.
  const gate: Gate = new Map();
  try { await verifyStore(deps, path, gate); } catch (error) { return failed(error); }
  try { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); } catch (error) { return failed(error); }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let before: Loaded;
    try { before = await load(deps, commonDir, gate); } catch (error) { return failed(error); }
    const record = change(before.record);
    if (!record) return { ok: true, record: before.record };
    const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let renamed = false;
    let releaseError: unknown;
    try {
      await io.writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await deps.beforeCommit?.(attempt);
      // The compare and the rename happen under one lock, so two writers can't both pass the compare.
      const lock = await acquire(io, `${path}.lock`, deps.lockWaitMs ?? LOCK_WAIT_MS);
      try {
        if (await rawNow(io, path) === before.raw) { await io.rename(temp, path); renamed = true; }
      } finally {
        await release(io, lock).catch((error: unknown) => { releaseError = error; });
      }
    } catch (error) {
      await io.rm(temp, { force: true }).catch(() => undefined);
      return failed(error);
    }
    if (!renamed) { await io.rm(temp, { force: true }).catch(() => undefined); continue; }
    if (releaseError === undefined) return { ok: true, record };
    const warning = `the trust record was written, but its lock ${path}.lock can't be removed: ${describe(releaseError)}`;
    note(deps, warning);
    return { ok: true, record, warning };
  }
  return { ok: false, kind: "failed", reason: `the trust record kept changing during ${MAX_ATTEMPTS} attempts; nothing was accepted` };
}

// The lock names its owner. It is made whole by one link, removed only by its owner, and taken over only when its
// owner is gone: a process on this host that no longer runs, or this process when it no longer holds it. An owner
// that is alive keeps it however long it stalls; a writer that can't get it in time accepts nothing.
const LOCK_WAIT_MS = 5_000;
interface LockOwner { pid: number; host: string; token: string }
interface Held extends LockOwner { path: string }
const heldHere = new Set<string>();

async function acquire(io: TrustIo, path: string, waitMs: number): Promise<Held> {
  const me: Held = { pid: process.pid, host: hostname(), token: randomBytes(8).toString("hex"), path };
  const temp = `${path}.${me.token}.tmp`;
  await io.writeFile(temp, JSON.stringify({ pid: me.pid, host: me.host, token: me.token }), { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try { await io.link(temp, path); heldHere.add(me.token); return me; } catch (error) {
        if (code(error) !== "EEXIST") throw error;
      }
      const owner = await readOwner(io, path);
      if (owner === null) continue;
      // A gone owner is taken over; the pass still ends with the deadline check, in case recovery is itself stuck.
      const gone = owner !== "unreadable" && isGone(owner);
      if (gone) await takeOver(io, path, owner);
      if (Date.now() > deadline) {
        const who = owner === "unreadable" ? "an owner it doesn't name"
          : `process ${owner.pid} on ${owner.host}${gone ? `, which is gone, but ${path}.recover blocks taking it over` : ""}`;
        throw Object.assign(new Error(`${path} is held by ${who}`), { code: "ELOCKED" });
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 20));
    }
  } finally {
    await io.rm(temp, { force: true }).catch(() => undefined);
  }
}

async function release(io: TrustIo, held: Held): Promise<void> {
  try {
    const owner = await readOwner(io, held.path);
    if (owner !== null && owner !== "unreadable" && owner.token === held.token) await io.rm(held.path);
  } finally {
    heldHere.delete(held.token);
  }
}

/** Removes a gone owner's lock. One recovery at a time, under its own guard, and only if the lock is still that owner's. */
async function takeOver(io: TrustIo, path: string, gone: LockOwner): Promise<void> {
  const guard = `${path}.recover`;
  try { await io.writeFile(guard, String(process.pid), { flag: "wx" }); } catch (error) {
    if (code(error) === "EEXIST") return;
    throw error;
  }
  try {
    const owner = await readOwner(io, path);
    if (owner !== null && owner !== "unreadable" && owner.token === gone.token) await io.rm(path);
  } finally {
    await io.rm(guard, { force: true });
  }
}

async function readOwner(io: TrustIo, path: string): Promise<LockOwner | null | "unreadable"> {
  const raw = await rawNow(io, path);
  if (raw === null) return null;
  try {
    const owner = JSON.parse(raw) as Partial<LockOwner>;
    if (typeof owner.pid === "number" && typeof owner.host === "string" && typeof owner.token === "string") return owner as LockOwner;
  } catch { /* falls through */ }
  return "unreadable";
}

function isGone(owner: LockOwner): boolean {
  if (owner.host !== hostname()) return false;
  if (owner.pid === process.pid) return !heldHere.has(owner.token);
  try { process.kill(owner.pid, 0); return false; } catch (error) { return code(error) === "ESRCH"; }
}

async function rawNow(io: TrustIo, path: string): Promise<string | null> {
  try { return await io.readFile(path, "utf8"); } catch (error) {
    if (code(error) === "ENOENT") return null;
    throw error;
  }
}
/** The log is best-effort: a sink that throws or rejects never changes a result, above all a committed one. */
function note(deps: TrustDeps, message: string): void {
  try {
    const sent: unknown = deps.log?.(message);
    if (sent && typeof (sent as PromiseLike<unknown>).then === "function") Promise.resolve(sent).catch(() => undefined);
  } catch { /* the result stands without its log line */ }
}
function describe(error: unknown): string {
  if (code(error) === "ELOCKED") return (error as Error).message;
  return code(error) ?? (error instanceof Error ? error.message : String(error));
}
function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}
