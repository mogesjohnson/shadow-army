import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { HarnessGitHeld, withConfig, type GitResult, type HarnessKind, type Retry } from "./harness.js";

export { withConfig };
import { Serial } from "./serial.js";

/**
 * WSP-10's hold. Harness git compares what git reads for each repository it runs in (config, `hooks/`, `info/`,
 * a worktree's `.git` file, `gitdir` and `commondir`, and the same for every checked-out submodule, at any depth)
 * with the state Shadow Army last trusted. Any other change, or anything the scan can't inspect, holds harness
 * git, across restarts, until it is gone. `branch.*` and `remote.*` are left out, as `git push -u` writes them.
 * Not here: the copies of trusted files a card diffs from (M2).
 */

/** Hash of each watched thing, by a label that names the file the way the transcript line shows it. */
export type TrustedState = Record<string, string>;

/** Where git for a repository is: what harness git is given as GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR. */
export interface GitRepo { gitDir: string; workTree: string; commonDir: string }
/**
 * `started`, when given, is called once git may run (its sweep entry recorded): the hold keeps its queue until then.
 * `again`, when given, is awaited before a retry: the hold gates it as the first attempt, and gives its `started` (C41).
 */
export interface GitRunner { run(args: string[], kind?: HarnessKind, started?: () => void, again?: () => Promise<Retry>): Promise<GitResult> }

/** One audit row per transition (C37): a state trusted, a hold raised or released, an inspection started or finished. */
export interface HoldEvent { event: "trusted" | "held" | "released" | "inspecting" | "inspected"; files?: string[]; hashes?: TrustedState; reason?: string }
const EVENTS = ["trusted", "held", "released", "inspecting", "inspected"];

export interface HarnessHoldOptions {
  /** The folder's own checkout. This army's snapshots and worktrees join it with `register`. */
  repo: GitRepo;
  /**
   * Harness git for any repository, a submodule's included (it gets that submodule's own git folder).
   * `config` is command-line config it must add, with `withConfig` on its environment: git passes that on
   * to the git it runs inside each submodule, at any depth.
   */
  gitFor(repo: GitRepo, config?: [string, string][]): GitRunner;
  /** The post office's own file for this repository's hold, kept beside its log. */
  statePath: string;
  /** The audit log. A promise is its acknowledgement: the row stays pending, in the record, until it resolves (PO-5, C48). */
  log?: (event: HoldEvent) => Promise<void> | void;
  /** The environment `gitFor`'s git runs with (default `process.env`): it names the global and system config files. */
  env?: NodeJS.ProcessEnv;
  /**
   * Reuse the scan's git output while what it read is unchanged, and read an index with no gitlink instead of listing
   * it (default true). Off only where a test fails the scan's own git.
   */
  reuse?: boolean;
  /** The scan's bounds: entries in one repository's metadata, its submodules' included, and bytes in one file. */
  limits?: { entries?: number; bytes?: number };
}

interface Persisted {
  version: 2;
  repos: GitRepo[];
  /** By repository (`keyOf`). */
  trusted: Record<string, TrustedState>;
  held?: { files: string[] };
  /** Audit rows this record holds that the log may not have yet: logged at the end of the next operation, or at the start (C29, C37). */
  unlogged?: HoldEvent[];
  /** An inspection had started and its outcome wasn't written: a restart compares with the trusted state (C27, C31, C33). */
  checking?: boolean;
  turnOpen?: boolean;
  /** A harness git command had started and its after-check hadn't finished. */
  running?: boolean;
  /** A guard or audit command timed out twice (WSP-10). */
  timeout?: string;
  /** Repositories (`keyOf`) whose removal Shadow Army's own command began: a folder of one gone isn't held (C21). */
  removing?: string[];
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const slash = (path: string) => path.replace(/\\/g, "/");
/**
 * The real path, so a path through a link, junction or short name has one identity. A folder that is gone keeps it:
 * the nearest folder still there is resolved and the rest is appended, so `git worktree remove` doesn't change a key.
 */
const real = (path: string): string => {
  try { return realpathSync.native(path); } catch {
    const full = resolve(path), parent = dirname(full);
    return parent === full ? full : join(real(parent), basename(full));
  }
};
const canon = (path: string) => { const out = slash(real(path)); return process.platform === "linux" ? out : out.toLowerCase(); };
const keyOf = (repo: GitRepo) => canon(repo.gitDir);
/** One repository is the whole tuple git is given: its administration folder, working tree and common folder (C9). */
const same = (a: GitRepo, b: GitRepo) => keyOf(a) === keyOf(b) && canon(a.workTree) === canon(b.workTree) && canon(a.commonDir) === canon(b.commonDir);
const flat = (byRepo: Record<string, TrustedState>): TrustedState => Object.assign({}, ...Object.values(byRepo));
const uncounted = /^(branch|remote)\./i;
const LIMITS = { entries: 10_000, bytes: 16 * 1024 * 1024, repos: 1_000 };

/**
 * The scan's git output, reused while every file that output depends on holds the same bytes (WSP-10). A scan
 * spawns git two or three times per repository, before and after every harness git command; the files are read
 * instead, and git runs again the moment one differs. Content is hashed, never size or time. A file git read
 * last time that is now missing or can't be read, or any input that can't be read, sends the call back to git.
 */
interface Inputs { watch: string[]; required: string[] }
const CONFIG_LIST = "config\0--list\0--show-origin\0--show-scope\0-z";
const INCLUDE = /^include(?:if\..*)?\.path\n(.+)$/is;

/** The global config files git may read, there or not: a new one is a change too. */
function globalConfigs(env: NodeJS.ProcessEnv): string[] {
  if (env.GIT_CONFIG_GLOBAL) return [resolve(env.GIT_CONFIG_GLOBAL)];
  const home = env.HOME || homedir();
  return [join(home, ".gitconfig"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config")];
}

/** What a scan's git call reads, from its own last output, or undefined for a call that isn't reused. */
function inputsOf(env: NodeJS.ProcessEnv, repo: GitRepo, args: string[], result: GitResult): Inputs | undefined {
  const joined = args.join("\0");
  if (joined === "ls-files\0--stage\0-z") return { watch: [join(repo.gitDir, "index")], required: [] };
  if (args.length === 5 && joined.startsWith("config\0--file\0") && joined.endsWith("\0--list\0-z")) return { watch: [args[2]!], required: [args[2]!] };
  if (joined !== CONFIG_LIST) return undefined;
  const required = new Set<string>(), watch = new Set([...globalConfigs(env), join(repo.commonDir, "config"), join(repo.gitDir, "config.worktree"), join(repo.gitDir, "HEAD")]);
  if (env.GIT_CONFIG_SYSTEM) watch.add(resolve(env.GIT_CONFIG_SYSTEM));
  const fields = result.stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const origin = fields[i + 1]!, entry = fields[i + 2]!;
    if (!origin.startsWith("file:")) continue;
    const file = resolve(repo.workTree, origin.slice("file:".length));
    required.add(file);
    // An include's target, there or not: its appearing changes what git reads.
    const named = INCLUDE.exec(entry)?.[1];
    if (named) watch.add(named.startsWith("~/") ? join(homedir(), named.slice(2)) : resolve(dirname(file), named));
  }
  return { watch: [...watch, ...required], required: [...required] };
}

/** The inputs' hash, or undefined when one can't be relied on. */
function hashInputs(env: NodeJS.ProcessEnv, inputs: Inputs): string | undefined {
  const parts = [Object.entries(env).filter(([name]) => /^(GIT_|HOME$|XDG_CONFIG_HOME$|USERPROFILE$)/.test(name)).sort().join("\0")];
  for (const path of inputs.watch) {
    try { parts.push(`${path}\0${sha(readFileSync(path))}`); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (inputs.required.includes(path) || (code !== "ENOENT" && code !== "ENOTDIR")) return undefined;
      parts.push(`${path}\0missing`);
    }
  }
  return sha(parts.join("\0"));
}

export class GitMemo {
  /** `env`: the environment the scan's git runs with, which names the global and system config files. */
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
  private readonly entries = new Map<string, { inputs: Inputs; hash: string; result: GitResult }>();
  /** `gitFor`, with the scan's calls reused while their inputs hold. A call with command-line config always runs. */
  gitFor(gitFor: HarnessHoldOptions["gitFor"]): HarnessHoldOptions["gitFor"] {
    return (repo, config) => {
      if (config?.length) return gitFor(repo, config);
      // Made only when git runs: making one resolves git across PATH, a few hundred real paths on Windows, and a
      // reused call runs nothing. The command's own runner still resolves git and its untrusted folders (WSP-10).
      let made: GitRunner | undefined;
      const git = { run: (...args: Parameters<GitRunner["run"]>) => (made ??= gitFor(repo, config)).run(...args) };
      return {
        run: async (args, ...rest) => {
          const key = `${keyOf(repo)}\0${canon(repo.workTree)}\0${args.join("\0")}`, last = this.entries.get(key);
          if (last && hashInputs(this.env, last.inputs) === last.hash) return last.result;
          this.entries.delete(key);
          // What git may read, as known before it runs: a file among them that changes meanwhile isn't reused.
          const known = last?.inputs ?? inputsOf(this.env, repo, args, { code: 0, stdout: "", stderr: "" });
          const before = known && hashInputs(this.env, known);
          const result = await git.run(args, ...rest);
          const inputs = result.code === 0 ? inputsOf(this.env, repo, args, result) : undefined;
          const hash = inputs && before !== undefined && hashInputs(this.env, known!) === before ? hashInputs(this.env, inputs) : undefined;
          if (inputs && hash) this.entries.set(key, { inputs, hash, result });
          return result;
        },
      };
    };
  }
}

/** A pointer file that doesn't match the tuple its repository registered with (WSP-10). */
class PointerError extends Error {
  constructor(readonly path: string, message: string) { super(message); }
}

/** A pointer slot the scan hashes nothing for: the file is missing, or `.git` is a folder. */
const ABSENT = "absent";

/** Something the scan can't inspect: a special file, an unreadable one, too many entries, a failed listing. */
/** Held by the check after a command that did run: `result` is what it returned, so a caller can tell what it changed. */
export class HarnessGitHeldAfter extends HarnessGitHeld {
  constructor(reason: string, readonly result: GitResult) { super(reason); }
}

export class Uninspectable extends Error {
  /** `fatal`: a bound was passed, so the rest of the scan can't be relied on either. */
  constructor(readonly path: string, why: string, readonly fatal = false) { super(`${path} can't be inspected: ${why}`); }
}


/** A regular file's bytes, opened without blocking and checked once open, so a FIFO or a swapped file can't stall it. */
function readRegular(path: string, maxBytes: number): Buffer {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); } catch (error) { throw new Uninspectable(path, (error as Error).message); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Uninspectable(path, "not a regular file");
    if (stat.size > maxBytes) throw new Uninspectable(path, `larger than ${maxBytes} bytes`);
    return readFileSync(fd);
  } catch (error) {
    throw error instanceof Uninspectable ? error : new Uninspectable(path, (error as Error).message);
  } finally { closeSync(fd); }
}

/** `bytes` split at each NUL. */
function split(bytes: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let from = 0;
  for (let at = bytes.indexOf(0); at >= 0; from = at + 1, at = bytes.indexOf(0, from)) out.push(bytes.subarray(from, at));
  out.push(bytes.subarray(from));
  return out;
}

/**
 * True only when `bytes`, an index file, can hold no gitlink, read by parsing it, so the scan needn't spawn
 * `git ls-files` for it (WSP-10). Entries of versions 2-4 keep their mode at a fixed offset (a gitlink's is 160000);
 * what follows them is extensions, each a signature, a size and data. A split index ("link") keeps entries in
 * another file and a sparse one ("sdir") folds them into folders, so either goes to git, as does anything unexpected:
 * another version, a trailer that isn't the SHA-1 or SHA-256 of the rest (a truncated or damaged index git would
 * refuse), or an entry or extension that doesn't parse. A path name that merely holds "link" is no reason to go.
 */
export function indexHoldsNoGitlink(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "DIRC") return false;
  const version = bytes.readUInt32BE(4);
  if (![2, 3, 4].includes(version)) return false;
  const sealed = (algorithm: string, size: number) => bytes.length >= 12 + size
    && createHash(algorithm).update(bytes.subarray(0, bytes.length - size)).digest().equals(bytes.subarray(bytes.length - size));
  const hash = sealed("sha1", 20) ? 20 : sealed("sha256", 32) ? 32 : 0;
  if (!hash) return false;
  const end = bytes.length - hash, fixed = 40 + hash + 2;
  let at = 12;
  for (let left = bytes.readUInt32BE(8); left > 0; left--) {
    if (at + fixed > end) return false;
    if ((bytes.readUInt32BE(at + 24) & 0o170000) === 0o160000) return false;
    let name = at + fixed;
    if (bytes.readUInt16BE(name - 2) & 0x4000) { if (version === 2) return false; name += 2; }
    if (version === 4) {
      // A varint (how much of the last path to drop) and the rest of the path; no padding.
      let byte: number;
      do { if (name >= end) return false; byte = bytes[name++]!; } while (byte & 0x80);
    }
    const nul = bytes.indexOf(0, name);
    if (nul < 0 || nul >= end) return false;
    const next = version === 4 ? nul + 1 : at + ((name - at + (nul - name) + 8) & ~7);
    if (next > end) return false;
    for (let pad = nul + 1; pad < next; pad++) if (bytes[pad] !== 0) return false;
    at = next;
  }
  while (at < end) {
    if (at + 8 > end) return false;
    const signature = bytes.toString("latin1", at, at + 4);
    // One starting outside A-Z is required: git refuses an index with one it doesn't know, and "link" and "sdir" are two.
    if (signature === "link" || signature === "sdir" || !/^[A-Z]/.test(signature)) return false;
    at += 8 + bytes.readUInt32BE(at + 4);
  }
  return at === end;
}

/** `indexHoldsNoGitlink` for `repo`'s own index; false for no index, one past the byte bound, or GIT_INDEX_FILE set. */
function noGitlinks(env: NodeJS.ProcessEnv, repo: GitRepo, maxBytes: number): boolean {
  if (Object.keys(env).some((name) => name.toUpperCase() === "GIT_INDEX_FILE")) return false;
  try { return indexHoldsNoGitlink(readRegular(join(repo.gitDir, "index"), maxBytes)); } catch { return false; }
}

/** What `path` is, without following a link; undefined when it is missing. */
function typeOf(path: string): "file" | "folder" | "link" | "other" | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? "file" : stat.isDirectory() ? "folder" : stat.isSymbolicLink() ? "link" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Uninspectable(path, (error as Error).message);
  }
}

/**
 * `env`: the environment the scan's git runs with. `files`: one check's hashes by path, shared by every repository
 * it scans, so what they share (the common folder's hooks and info) is read once per check; a new check starts with
 * none. `index`: gitlinks are looked for in the index's own bytes first (`noGitlinks`); off where `reuse` is.
 */
export interface ScanOptions { env?: NodeJS.ProcessEnv; files?: Map<string, string>; index?: boolean }

/** One repository's walk: everything git reads there, its checked-out submodules' included, at any depth. */
class Scan {
  readonly state: TrustedState = {};
  readonly names = new Set<string>();
  /** What couldn't be inspected. The scan goes on past each, so a change elsewhere is still named. */
  readonly problems = new Set<string>();
  private entries = 0;
  private readonly seen = new Set<string>();
  private readonly limits: typeof LIMITS;

  private readonly files: Map<string, string>;
  constructor(private readonly main: GitRepo, private readonly gitFor: HarnessHoldOptions["gitFor"], limits: HarnessHoldOptions["limits"] = {},
    private readonly options: ScanOptions = {}) {
    this.limits = { ...LIMITS, ...limits };
    this.files = options.files ?? new Map();
  }

  where(path: string) {
    const rel = relative(this.main.workTree, path);
    return slash(rel.startsWith("..") || isAbsolute(rel) ? path : rel);
  }

  private count(path: string) {
    if (++this.entries > this.limits.entries) throw new Uninspectable(path, `more than ${this.limits.entries} entries`, true);
  }

  /** One step of the walk: a problem in it is recorded, and the walk goes on, unless it is fatal. */
  private async step(work: () => unknown) {
    try { await work(); } catch (error) {
      if (!(error instanceof Uninspectable) || error.fatal) throw error;
      this.problems.add(this.where(error.path));
    }
  }

  /** A file's hash, or a link's target and its file's hash. Anything else can't be inspected. */
  private hashFile(path: string, label = this.where(path)) {
    const known = this.files.get(path);
    if (known !== undefined) { this.state[label] = known; return; }
    const type = typeOf(path);
    if (type === undefined) return;
    if (type === "folder" || type === "other") throw new Uninspectable(path, "not a regular file");
    let target = "";
    if (type === "link") { try { target = `link:${readlinkSync(path)}\0`; } catch (error) { throw new Uninspectable(path, (error as Error).message); } }
    this.state[label] = sha(Buffer.concat([Buffer.from(target), readRegular(path, this.limits.bytes)]));
    this.files.set(path, this.state[label]);
  }

  private hashFolder(folder: string) {
    const type = typeOf(folder);
    if (type === undefined) return;
    if (type !== "folder") { this.hashFile(folder); return; }
    let names: string[];
    try { names = readdirSync(folder); } catch (error) { throw new Uninspectable(folder, (error as Error).message); }
    for (const name of names.sort()) {
      this.count(folder);
      const path = join(folder, name);
      if (typeOf(path) === "folder") this.hashFolder(path); else this.hashFile(path);
    }
  }

  /** The config git reads, every scope but the command line, includes followed, one hash per file it came from. */
  private async hashConfig(git: GitRunner, repo: GitRepo) {
    const result = await git.run(["config", "--list", "--show-origin", "--show-scope", "-z"]);
    if (result.code !== 0) throw new Uninspectable(join(repo.gitDir, "config"), `git config --list failed: ${result.stderr.trim()}`);
    const fields = result.stdout.split("\0");
    const groups = new Map<string, string[]>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const [scope, origin, entry] = [fields[i]!, fields[i + 1]!, fields[i + 2]!];
      this.addName(entry);
      if (scope === "command" || !origin.startsWith("file:") || uncounted.test(entry)) continue;
      const key = this.where(resolve(repo.workTree, origin.slice("file:".length)));
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    for (const [key, entries] of groups) this.state[`config ${key}`] = sha(entries.join("\0"));
  }

  /** A submodule name from a `submodule.<name>.<variable>` entry, for a guard command's `ignore` overrides. */
  private addName(entry: string) {
    const key = entry.split("\n", 1)[0]!, last = key.lastIndexOf(".");
    if (/^submodule\./i.test(key) && last > "submodule.".length) this.names.add(key.slice("submodule.".length, last));
  }

  /** The names this working tree's `.gitmodules` gives. */
  private async gitmodules(git: GitRunner, repo: GitRepo) {
    const file = join(repo.workTree, ".gitmodules");
    if (typeOf(file) === undefined) return;
    readRegular(file, this.limits.bytes); // a special file can't be read by git config either
    const result = await git.run(["config", "--file", file, "--list", "-z"]);
    if (result.code !== 0) throw new Uninspectable(file, `git config --file failed: ${result.stderr.trim()}`);
    for (const entry of result.stdout.split("\0")) this.addName(entry);
  }

  async walk(repo: GitRepo) {
    if (this.seen.size >= this.limits.repos) throw new Uninspectable(repo.workTree, `more than ${this.limits.repos} repositories`, true);
    this.seen.add(keyOf(repo));
    const git = this.gitFor(repo);
    // A worktree's or a submodule's own pointers: its `.git` file, and its git folder's `gitdir` and `commondir`.
    const dotGit = join(repo.workTree, ".git");
    await this.step(() => { if (typeOf(dotGit) !== "folder") this.hashFile(dotGit, `submodule ${this.where(dotGit)}`); });
    for (const name of ["commondir", "gitdir"]) await this.step(() => this.hashFile(join(repo.gitDir, name), `submodule ${this.where(join(repo.gitDir, name))}`));
    await this.step(() => this.hashConfig(git, repo));
    for (const folder of new Set([repo.commonDir, repo.gitDir])) for (const name of ["hooks", "info"]) await this.step(() => this.hashFolder(join(folder, name)));
    await this.step(() => this.gitmodules(git, repo));
    await this.step(() => this.submodules(git, repo));
  }

  /** Each gitlink in the index whose folder is checked out, followed. */
  private async submodules(git: GitRunner, repo: GitRepo) {
    if (this.options.index && noGitlinks(this.options.env ?? process.env, repo, this.limits.bytes)) return;
    const listed = await git.run(["ls-files", "--stage", "-z"]);
    if (listed.code !== 0) throw new Uninspectable(join(repo.gitDir, "index"), `git ls-files failed: ${listed.stderr.trim()}`);
    const paths = new Set<string>();
    // Each record decoded strictly from git's own bytes, where the runner gives them: a path that isn't UTF-8 would
    // read back as another name, a folder that isn't there, so its submodule would go unscanned. A literal U+FFFD is
    // text (C45). Without the bytes, any U+FFFD counts as a failed decoding.
    const strict = new TextDecoder("utf-8", { fatal: true });
    const decode = (bytes: Buffer) => { try { return { record: strict.decode(bytes), text: true }; } catch { return { record: bytes.toString("utf8"), text: false }; } };
    const records = listed.bytes ? split(listed.bytes).map(decode) : listed.stdout.split("\0").map((record) => ({ record, text: !record.includes("�") }));
    for (const { record, text } of records) {
      if (!record) continue;
      const match = /^(\d{6}) [0-9a-f]+ \d\t([\s\S]+)$/.exec(record);
      if (!match) throw new Uninspectable(join(repo.gitDir, "index"), "a record git ls-files gave can't be parsed");
      if (match[1] === "160000" && !text) throw new Uninspectable(join(repo.gitDir, "index"), "a gitlink's path isn't text");
      if (match[1] === "160000") paths.add(match[2]!);
    }
    for (const path of paths) await this.step(() => this.submodule(repo, path));
  }

  private async submodule(parent: GitRepo, path: string) {
    this.names.add(path);
    const folder = join(parent.workTree, path), dotGit = join(folder, ".git");
    const type = typeOf(dotGit);
    if (type === undefined) return; // not checked out
    let gitDir = dotGit;
    if (type !== "folder") {
      this.hashFile(dotGit, `submodule ${this.where(dotGit)}`);
      const named = /^gitdir:\s*(.+?)\s*$/m.exec(readRegular(dotGit, this.limits.bytes).toString("utf8"))?.[1];
      if (!named) return; // git can't run there either; the file's hash is compared
      gitDir = resolve(folder, named);
    }
    if (typeOf(gitDir) !== "folder") { this.state[`submodule ${this.where(gitDir)}`] = "missing"; return; }
    const repo: GitRepo = { gitDir, workTree: folder, commonDir: gitDir };
    if (this.seen.has(keyOf(repo))) return; // a cycle, or two gitlinks sharing a git folder
    const commondir = join(gitDir, "commondir");
    if (typeOf(commondir) !== undefined) repo.commonDir = resolve(gitDir, readRegular(commondir, this.limits.bytes).toString("utf8").trim());
    this.state[`submodule ${this.where(gitDir)}`] = "present";
    await this.walk(repo);
  }
}

/** What git reads for `repo`, labelled from `main`'s working tree, and the submodule names a guard command must not let `ignore` hide. */
export async function readState(main: GitRepo, repo: GitRepo, gitFor: HarnessHoldOptions["gitFor"], limits?: HarnessHoldOptions["limits"], options?: ScanOptions) {
  const scan = new Scan(main, gitFor, limits, options);
  try { await scan.walk(repo); } catch (error) {
    if (!(error instanceof Uninspectable)) throw error;
    return { state: scan.state, names: [...scan.names].sort(), problems: [scan.where(error.path)], fatal: true };
  }
  return { state: scan.state, names: [...scan.names].sort(), problems: [...scan.problems].sort(), fatal: false };
}

/** Labels that differ: added, removed or changed. The same label as in the transcript line. */
export function changedFiles(trusted: TrustedState, current: TrustedState): string[] {
  const names = new Set([...Object.keys(trusted), ...Object.keys(current)]);
  return [...names].filter((name) => trusted[name] !== current[name]).map((name) => name.replace(/^(config|submodule) /, "")).sort();
}

export type HoldCheck = { held: false } | { held: true; files: string[]; line: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isRepo = (value: unknown) => isObject(value) && ["gitDir", "workTree", "commonDir"].every((key) => typeof value[key] === "string");
const isStrings = (value: unknown) => isObject(value) && Object.values(value).every((item) => typeof item === "string");

/** The record's shape, checked before any of it is trusted. */
function valid(value: unknown): value is Persisted {
  return isObject(value) && value.version === 2 && Array.isArray(value.repos) && value.repos.every(isRepo)
    && isObject(value.trusted) && Object.values(value.trusted).every(isStrings)
    && (value.held === undefined || (isObject(value.held) && Array.isArray(value.held.files) && value.held.files.every((file) => typeof file === "string")))
    && (value.unlogged === undefined || (Array.isArray(value.unlogged) && value.unlogged.every((item) => isObject(item)
      && (item.event === undefined || EVENTS.includes(item.event as string)) && (item.reason === undefined || typeof item.reason === "string")
      && (item.files === undefined || (Array.isArray(item.files) && item.files.every((file) => typeof file === "string")))
      && (item.hashes === undefined || isStrings(item.hashes)))))
    && ["turnOpen", "running", "checking"].every((key) => value[key] === undefined || typeof value[key] === "boolean")
    && (value.timeout === undefined || typeof value.timeout === "string")
    && (value.removing === undefined || (Array.isArray(value.removing) && value.removing.every((key) => typeof key === "string")));
}

const UNREADABLE = ["can't be read, so what the last post office trusted is unknown", "accept the folder as it is to go on"] as const;
const UNRECORDED = "a harness git command stopped before its outcome was recorded, so it may have timed out";

export class HarnessHold {
  private repos: GitRepo[];
  /** Undefined until a state could be read and trusted; nothing is recorded before then. */
  private trusted: Record<string, TrustedState> | undefined;
  private files: string[] | undefined;
  private turnOpen = false;
  /** Harness git commands started whose after-check hasn't finished: the record says `running` while any is (C10). */
  private active = 0;
  /**
   * An inspection started whose outcome isn't written: the record says `checking`. Set by the write before its
   * scan, and cleared only by the write that records that scan's result, so a scan that rejects, or a result whose
   * write fails, leaves it set for every later write (C27, C31, C36).
   */
  private checking = false;
  private timeout: string | undefined;
  /** Submodule names, at any depth, from the last scan. */
  private names: string[] = [];
  /** The last record exists but can't be read or checked: held, and the record left as it is, until the owner accepts. */
  private unverified = false;
  /** Repositories (`keyOf`) whose removal began (C21). */
  private removing: string[] = [];
  /** Audit rows not logged yet: written with the record first, then logged, once, at the end of the operation (C29, C37). */
  private pending: HoldEvent[] = [];
  /** The line of the hold `files` is, for a command whose gate is checked again after its check (C28). */
  private heldLine: string | undefined;
  /**
   * The one queue (C31-C40): every operation that reads or writes the record, scans, registers or gates a command
   * runs here, one at a time, in the order called. One instance per state file: a second one stands for another
   * process, a restart, whose only link to this one is the record's write-ahead markers.
   */
  private readonly queue = new Serial();
  /** The record on disk holds every pending audit row: false after a write that failed, until one succeeds. */
  private recorded = true;

  /** The scan's git, its calls reused while what they read holds the same bytes. */
  private readonly scanGit: HarnessHoldOptions["gitFor"];
  constructor(private readonly options: HarnessHoldOptions) { this.repos = [options.repo]; this.scanGit = options.reuse === false ? options.gitFor : new GitMemo(options.env).gitFor(options.gitFor); }

  get held() { return this.files !== undefined || this.timeout !== undefined; }

  /**
   * The post office's start. Where the last one ended held, with a turn or a command still open, or after a
   * timeout, or mid-inspection, the state that log last trusted is kept; otherwise the state as it is now is the
   * trusted one, but only where the scan finds no problem: one that does is compared with the saved state, and
   * held with it, so nothing but that saved state releases the hold (C22). A change since then can't be told
   * from the owner's. Its inspection is armed against the saved baseline before any metadata is read (C33).
   */
  start(): Promise<HoldCheck> { return this.op(() => this.startNow()); }

  private async startNow(): Promise<HoldCheck> {
    const saved = this.load();
    if (saved === "unreadable") { this.unverified = true; return this.checkNow(); }
    if (!saved) return this.checkNow();
    this.repos = [this.options.repo, ...saved.repos.filter((repo) => keyOf(repo) !== keyOf(this.options.repo))];
    this.trusted = saved.trusted;
    this.turnOpen = saved.turnOpen === true;
    this.pending = (saved.unlogged ?? []).map((event) => ({ ...event, event: event.event ?? "held" })); // logged at the end of the start (C29); an older record's rows are holds
    this.files = saved.held?.files; // so the same hold found again adds no second event
    this.checking = saved.checking === true;
    // A timeout's hold outlives the restart, until g tries again. So does a command whose outcome no write recorded:
    // its timeout may be the write that failed, and unchanged metadata can't say it wasn't (C25). That one is new here.
    this.timeout = saved.timeout ?? (saved.running ? UNRECORDED : undefined);
    if (!saved.timeout && saved.running) this.pending = [...this.pending, { event: "held", reason: UNRECORDED }];
    // No removal runs across a restart: a mark whose folder is still there is one that stopped, so it's dropped,
    // and a removal that goes on marks it again (C21).
    this.removing = (saved.removing ?? []).filter((key) => { const repo = this.repos.find((other) => keyOf(other) === key); return repo !== undefined && typeOf(repo.workTree) === undefined; });
    // Write-ahead (C33): everything restored is saved, with the inspection pending, before anything is read.
    this.write(() => { this.checking = true; }, [{ event: "inspecting" }]);
    const current = await this.read();
    if (!(saved.held || saved.turnOpen || saved.running || saved.timeout || saved.checking) && !current.problems.length) { this.trust(current.state); return { held: false }; }
    const { files, why } = this.compare(current);
    if (!files.length) {
      const released: HoldEvent[] = this.files ? [{ event: "released", reason: "undone while the post office was stopped" }] : [];
      this.write(() => { this.files = undefined; this.heldLine = undefined; this.checking = false; }, [{ event: "inspected" }, ...released]);
      // Held by a timeout, or an outcome no write recorded, alone: still held, and said so with its line (M1-AC10).
      return this.timeout ? { held: true, files: [], line: this.line([], this.timeout, "g tries again") } : { held: false };
    }
    return this.found(files, `${why === "changed" ? "differs from" : `${why}, or differs from`} what the last post office trusted · can't be told from your own edit`);
  }

  /** Before and after a command, and at each later use of the army: held while anything differs, and goes on once nothing does. */
  check(): Promise<HoldCheck> { return this.op(() => this.checkNow()); }

  private async checkNow(): Promise<HoldCheck> {
    if (this.unverified) { const held = this.raise([this.label(this.options.statePath)], ...UNREADABLE); this.write(); return held; }
    // Write-ahead (C27): the record says an inspection is pending before the scan, so a restart before its outcome is
    // written compares with the trusted state. A failed write here scans nothing, so nothing is known that disk lacks.
    this.write(() => { this.checking = true; }, [{ event: "inspecting" }]);
    const current = await this.read(); // a rejection leaves the marker set, on disk and here (C31)
    if (!this.trusted && !current.problems.length) { this.trust(current.state); return { held: false }; }
    const { files, why } = this.compare(current);
    if (files.length) return this.found(files, why);
    if (!this.files) { this.write(() => { this.checking = false; }, [{ event: "inspected" }]); return { held: false }; }
    this.write(() => { this.files = undefined; this.heldLine = undefined; this.checking = false; }, [{ event: "inspected" }, { event: "released" }]);
    return { held: false };
  }

  /** The owner answered y on the guard's card, or Shadow Army's own command changed these files: this is the trusted state. */
  accept(): Promise<void> {
    return this.op(async () => {
      const current = await this.read();
      if (current.problems.length) throw new Uninspectable(current.problems.join(", "), "the state can't be accepted");
      this.trust(current.state, true);
    });
  }

  /**
   * A snapshot or worktree this army made: its own metadata and submodules as they are now are trusted, and
   * harness git may run in it. What another covered repository also reads (the shared config, hooks, info, the
   * user's config) keeps the hash already trusted, so a change to it is still held (C13). A repository already
   * trusted is checked against that baseline, never trusted again: a change holds.
   */
  register(repo: GitRepo): Promise<void> { return this.op(() => this.registerNow(repo)); }

  /** In the queue, so no other registration, check or unregistration changes a baseline while this one is checked (C16). */
  private async registerNow(repo: GitRepo): Promise<void> {
    const key = keyOf(repo), known = this.repos.find((other) => keyOf(other) === key);
    if (known && !same(known, repo)) throw new Error(`harness git: ${repo.gitDir} is already registered with another working tree or common folder`);
    if (!this.trusted) throw new Error("harness git: a repository registers only once the folder's own state is trusted");
    const baseline = known ? this.trusted[key] : undefined;
    // Every slot, present or absent, checked before the scan. A known repository's pointer that no longer matches
    // isn't refused but held, by the comparison with its baseline below, as a check would hold it.
    let pointers: TrustedState = {};
    try { pointers = this.pointers(repo); } catch (error) { if (!(error instanceof PointerError) || !baseline) throw error; }
    // Write-ahead (C32): the inspection is recorded before the scan, so a restart before its outcome is written
    // compares with the trusted state. A scan that can't be relied on leaves it set, for the next check to record.
    this.write(() => { this.checking = true; }, [{ event: "inspecting" }]);
    let state: TrustedState = {};
    if (!baseline) {
      const scan = await readState(this.options.repo, repo, this.scanGit, this.options.limits, { env: this.options.env, index: this.options.reuse !== false });
      if (scan.problems.length) throw new Uninspectable(scan.problems.join(", "), "the repository can't be trusted");
      // The pointers the scan read are the ones checked against the tuple, not ones swapped in or added meanwhile (C15, C19).
      const moved = this.drift(pointers, scan.state);
      if (moved.length) throw new Error(`harness git: ${moved.join(", ")} changed while ${repo.gitDir} registered`);
      state = scan.state;
    }
    // Every covered repository, a known one among them, compared with its own trusted baseline, as a check compares
    // it: a shared file one of them trusted that changed or went, a removed include among them, holds (C42).
    const covered = this.compare(await this.read());
    const coveredWhy = covered.why === "changed" ? "changed since it was trusted" : covered.why;
    if (baseline) {
      if (covered.files.length) throw new HarnessGitHeld(this.found(this.merge(covered.files), coveredWhy).line);
      this.write(() => { this.checking = false; }, [{ event: "inspected" }]);
      return;
    }
    // Where a label's file sits (not where a link points), and whether that is inside a folder.
    const where = (label: string) => {
      const name = label.replace(/^(config|submodule) /, ""), full = isAbsolute(name) ? name : resolve(this.options.repo.workTree, name);
      const leaf = basename(full);
      return `${canon(dirname(full))}/${process.platform === "linux" ? leaf : leaf.toLowerCase()}`;
    };
    const inside = (path: string, folder: string) => (path + "/").startsWith(canon(folder).replace(/\/?$/, "/"));
    // Its own: inside its git folder, or its working tree (its `.git` file, its submodules) but not the common folder.
    const isOwn = (label: string) => { const path = where(label); return inside(path, repo.gitDir) || (inside(path, repo.workTree) && !inside(path, repo.commonDir)); };
    // Shared state another repository trusted that this tuple reads too: the common folder's hooks, info and config,
    // and config from outside every covered repository (the user's own). Compared whether present now or not (C39).
    const reads = (label: string) => {
      if (label.startsWith("submodule ") || isOwn(label)) return false;
      const path = where(label);
      if (!label.startsWith("config ")) return ["hooks", "info"].some((name) => inside(path, join(repo.commonDir, name)));
      return path === where(join(repo.commonDir, "config"))
        || !this.repos.some((other) => [other.gitDir, other.workTree, other.commonDir].some((folder) => inside(path, folder)));
    };
    const others = Object.entries(this.trusted).filter(([other]) => other !== key).map(([, hashes]) => hashes);
    const labels = new Set(Object.keys(state));
    for (const hashes of others) for (const label of Object.keys(hashes)) if (reads(label)) labels.add(label);
    // A shared config file the covered check found changed or gone (a removed include) keeps its prior hash for
    // the new tuple too, which reads it once it's back: one in the common folder, not in another worktree's (C47).
    const sharedConfig = (label: string) => label.startsWith("config ") && !isOwn(label) && inside(where(label), repo.commonDir)
      && !this.repos.some((other) => canon(other.gitDir) !== canon(repo.commonDir) && inside(where(label), other.gitDir));
    const changedShared = new Set(covered.files);
    for (const hashes of others) for (const label of Object.keys(hashes)) if (changedShared.has(label.replace(/^config /, "")) && sharedConfig(label)) labels.add(label);
    const own: TrustedState = {};
    for (const label of labels) {
      const before = isOwn(label) ? state[label] : others.find((hashes) => label in hashes)?.[label];
      if (before !== undefined) own[label] = before; // shared state no other repository trusted is left out, so it holds
    }
    // Shared state that already differs (changed, added or removed) is held, in the same write as the baseline, so
    // no restart trusts it (C17). The hold is raised first: a write that fails leaves nothing registered, but keeps
    // the hold and its event here, and the record still says an inspection is pending (C32).
    // A shared hold the covered check found is raised in that same write: the new tuple's valid metadata is saved
    // with it, keeping the prior hashes for the shared state, so a restart once it's undone covers the worktree (C47).
    const files = [...new Set([...changedFiles(own, state), ...covered.files])].sort();
    const held = files.length ? this.raise(this.merge(files), covered.files.length ? coveredWhy : "changed before it was registered") : undefined;
    this.write(() => { this.repos = [...this.repos, repo]; this.trusted = { ...this.trusted, [key]: own }; this.checking = false; },
      [{ event: "trusted", hashes: own }, { event: "inspected", ...(files.length ? { files } : {}) }]);
    // Recorded now. A held repository stays registered though this throws: the caller unregisters it to remove it.
    if (held) throw new HarnessGitHeld(held.line);
  }

  /**
   * A new repository's pointers, checked against the tuple it registers with (WSP-10): its `.git` (a file naming
   * `gitDir`, or `gitDir` itself), its `commondir` (required unless `gitDir` is the common folder) and any `gitdir`
   * (naming its `.git`). Gives every slot under the scan's label: the file's hash, or ABSENT where the scan hashes
   * nothing, so a slot that appears, goes or changes before the scan reads it differs (C19). Run before every scan.
   */
  private pointers(repo: GitRepo): TrustedState {
    const label = (path: string) => `submodule ${this.label(path)}`;
    const dotGit = join(repo.workTree, ".git"), commondir = join(repo.gitDir, "commondir"), gitdir = join(repo.gitDir, "gitdir");
    const out: TrustedState = { [label(dotGit)]: ABSENT, [label(commondir)]: ABSENT, [label(gitdir)]: ABSENT };
    const read = (path: string, what: string) => {
      const type = typeOf(path);
      if (type !== "file") throw new PointerError(path, `harness git: ${path} ${type === undefined ? "is missing" : "isn't a regular file"}, so ${what} can't be checked`);
      const text = readRegular(path, this.options.limits?.bytes ?? LIMITS.bytes);
      out[label(path)] = sha(text);
      return text.toString("utf8").trim();
    };
    const expect = (path: string, named: string, want: string) => {
      if (canon(named) !== canon(want)) throw new PointerError(path, `harness git: ${path} names ${named}, not the registered ${want}`);
    };
    if (typeOf(dotGit) === "folder") expect(dotGit, dotGit, repo.gitDir);
    else {
      const named = /^gitdir:\s*(.+)$/.exec(read(dotGit, "the working tree's git folder"))?.[1];
      if (!named) throw new PointerError(dotGit, `harness git: ${dotGit} names no git folder`);
      expect(dotGit, resolve(repo.workTree, named), repo.gitDir);
    }
    if (typeOf(commondir) !== undefined || canon(repo.gitDir) !== canon(repo.commonDir)) expect(commondir, resolve(repo.gitDir, read(commondir, "the common folder")), repo.commonDir);
    if (typeOf(gitdir) !== undefined) expect(gitdir, resolve(repo.gitDir, read(gitdir, "the working tree")), dotGit);
    return out;
  }

  /** The pointer slots the scan read differently from `pointers`: present for an absent slot, absent, or another hash. */
  private drift(pointers: TrustedState, state: TrustedState) {
    return Object.entries(pointers).filter(([label, hash]) => (state[label] ?? ABSENT) !== hash).map(([label]) => label.replace(/^submodule /, ""));
  }

  /**
   * Shadow Army's own command is about to remove it: recorded before anything goes, so a folder of it found gone,
   * now or after a restart, is that removal's and not held (C21, WSP-10). `unregister` finishes it; `endRemoval`
   * ends one that failed or stopped.
   */
  beginRemoval(repo: GitRepo): Promise<void> {
    return this.op(async () => {
      const key = keyOf(repo);
      if (key === keyOf(this.options.repo) || !this.repos.some((other) => same(other, repo)) || this.removing.includes(key)) return;
      this.write(() => { this.removing = [...this.removing, key]; });
    });
  }

  /** The removal `beginRemoval` recorded failed or stopped: a folder of it found gone after this is held (C21). */
  endRemoval(repo: GitRepo): Promise<void> {
    return this.op(async () => {
      const key = keyOf(repo);
      if (!this.removing.includes(key)) return;
      this.write(() => { this.removing = this.removing.filter((other) => other !== key); }); // a failed write leaves it to retry (C23)
    });
  }

  /** Shadow Army's own command removed it. In the queue: no command's gate or registration's baseline sees it half gone (C40). */
  unregister(repo: GitRepo): Promise<void> {
    return this.op(async () => {
      if (keyOf(repo) === keyOf(this.options.repo) || !this.repos.some((other) => same(other, repo))) return;
      const { [keyOf(repo)]: _gone, ...rest } = this.trusted ?? {};
      // The trusted state left, audited in the same write that saves it (C44, WSP-10).
      this.write(() => { // copies, not edits in place, so a failed write leaves it registered to retry (C23)
        this.repos = this.repos.filter((other) => !same(other, repo));
        this.removing = this.removing.filter((key) => key !== keyOf(repo));
        if (this.trusted) this.trusted = rest;
      }, this.trusted ? [{ event: "trusted", hashes: flat(rest) }] : []);
    });
  }

  /**
   * Review 184 C1, PO-1's recovery: a snapshot or worktree this army registered whose working tree is missing, so
   * removed outside `sa`, is unregistered: each exact registered tuple whose folder is found gone in the queue, with
   * its trusted state, in one audited write. Then what is left is checked again, so anything else that differs still
   * holds. The folder's own checkout is never forgotten. Undefined, with nothing scanned, when no such tree is gone.
   */
  forgetMissing(): Promise<HoldCheck | undefined> {
    return this.op(async () => {
      const gone = this.repos.filter((repo) => keyOf(repo) !== keyOf(this.options.repo) && typeOf(repo.workTree) === undefined);
      if (!gone.length) return undefined;
      const keys = new Set(gone.map(keyOf));
      const rest = Object.fromEntries(Object.entries(this.trusted ?? {}).filter(([key]) => !keys.has(key)));
      const reason = `${gone.map((repo) => this.label(repo.workTree)).join(", ")} removed outside Shadow Army, so unregistered`;
      this.write(() => { // copies, so a failed write leaves them registered and held to retry (C23)
        this.repos = this.repos.filter((repo) => !keys.has(keyOf(repo)));
        this.removing = this.removing.filter((key) => !keys.has(key));
        if (this.trusted) this.trusted = rest;
      }, this.trusted ? [{ event: "trusted", hashes: flat(rest), reason }] : []);
      return this.checkNow();
    });
  }

  /** The next use of the army tries again after a timeout (WSP-10): the release is audited (C37). */
  retry(): Promise<void> {
    return this.op(async () => {
      const released: HoldEvent[] = this.timeout ? [{ event: "released", reason: "g tries again" }] : [];
      this.write(() => { this.timeout = undefined; }, released);
    });
  }

  /**
   * Run harness git in `repo`, one this hold covers (all three paths), with the paths it was registered with,
   * between a check before and one after. The after-check runs whether the command succeeded or not, and a change
   * on either side holds; the command's own error is the one thrown. In three phases (C31-C40):
   * 1. In the queue: the gates, the before-check, the tuple found again and every gate again, then git started.
   *    The queue is held until git may run (its sweep entry recorded), so nothing lands between the last gate and git.
   * 2. Outside it, git runs; other operations go on. A timeout is held in memory the moment it's known (C24, C37).
   * 3. In the queue again: the timeout recorded, the after-check, and the running marker cleared.
   */
  async run(repo: GitRepo, args: string[], kind: HarnessKind = "other"): Promise<GitResult> {
    const { settled } = await this.queue.run(async () => {
      try { return await this.launch(repo, args, kind); } catch (error) { try { await this.drain(); } catch { /* the launch's error wins */ } throw error; }
    });
    let result: GitResult | undefined, failure: unknown;
    try { result = await settled; } catch (error) { failure = error; }
    return this.op(async () => {
      let after: HoldCheck | undefined;
      try {
        // Saved with the running marker still set, before the after-check. If that write fails, the hold still
        // stands here, and the next write records it (C24).
        if (failure instanceof HarnessGitHeld) { try { this.write(); } catch (written) { failure = written; } }
        after = await this.checkNow();
      } finally {
        // An after-check that failed leaves the outcome unknown: held here as a restart holds the `running` record,
        // until g tries again (C25). The decrement stays in memory; disk says running until a write records the
        // outcome with it, so a failed write here leaves the record on the safe side (C26).
        if (after === undefined && !this.held) { this.timeout = UNRECORDED; this.pending = [...this.pending, { event: "held", reason: UNRECORDED }]; }
        this.active--;
        this.write();
      }
      if (failure !== undefined) throw failure;
      if (after!.held) throw new HarnessGitHeldAfter(after.line, result!);
      return result!;
    });
  }

  /** Phase 1 of `run`, in the queue. Resolves, with git's outcome still to come, once git may run or has ended. */
  private async launch(repo: GitRepo, args: string[], kind: HarnessKind): Promise<{ settled: Promise<GitResult> }> {
    const covered = await this.ready(repo);
    // A guard command sees into every submodule: no `ignore`, in a config or a `.gitmodules`, at any depth (WSP-10).
    // The names are the last scan's, so each attempt's are those its own gate found (C46).
    const overrides = (): [string, string][] => kind !== "guard" ? []
      : [["diff.ignoreSubmodules", "none"], ...this.names.map((name): [string, string] => [`submodule.${name}.ignore`, "none"])];
    const config = overrides();
    this.write(() => { this.active++; });
    let started!: () => void, refused: unknown, settled!: Promise<GitResult>;
    const begun = new Promise<void>((done) => { started = done; });
    const ended = () => settled.then(() => {}, () => {});
    // A retry after a timeout, gated as the first attempt: in the queue, every check again, and the queue kept
    // until it may run (C41), with the overrides for the names that gate found (C46). The attempt before gives the
    // queue up first, if it never got as far as running.
    const again = () => {
      started();
      return new Promise<Retry>((give, refuse) => void this.queue.run(async () => {
        try { await this.ready(repo); } catch (error) { refused = error; try { await this.drain(); } catch { /* the gate's error wins */ } refuse(error); return; }
        let go!: () => void;
        const going = new Promise<void>((done) => { go = done; });
        give({ started: go, config: overrides() });
        await Promise.race([going, ended()]);
      }));
    };
    settled = (async () => this.options.gitFor(covered, config).run(args, kind, started, again))(); // a throw is an outcome too
    // Held in memory the moment it's known, with its event pending, whichever phase is running (C24, C37). A retry
    // its gate refused didn't time out.
    settled.catch((error: unknown) => { if (error instanceof HarnessGitHeld && error !== refused) this.timedOut(error.reason); });
    await Promise.race([begun, ended()]);
    return { settled }; // wrapped: a promise returned bare would be adopted, keeping the queue until git ends
  }

  /**
   * Every check before an attempt of a command, in the queue: the gates, the before-check, the tuple found again
   * and every gate again (C28, C40), then the before-check's rows, a release among them, logged before git
   * resumes (PO-5, C43), each write acknowledged (C48). A log that throws or rejects stops it. Gives the tuple git runs in.
   */
  private async ready(repo: GitRepo): Promise<GitRepo> {
    const find = () => {
      const covered = this.repos.find((other) => same(other, repo));
      if (!covered) throw new Error(`harness git: ${repo.gitDir} isn't a repository this hold covers`);
      return covered;
    };
    this.gate(find(), false);
    const before = await this.checkNow();
    if (before.held) throw new HarnessGitHeld(before.line);
    const covered = find();
    this.gate(covered, true);
    await this.drain();
    return covered;
  }

  /** Every gate on a command: a timeout, a removal under way, a gone working tree, a hold (C20, C21, C28, C40). */
  private gate(covered: GitRepo, checked: boolean) {
    if (this.timeout) throw new HarnessGitHeld(this.timeout);
    const gone = typeOf(covered.workTree) === undefined;
    // Its folder is gone in a removal recorded as begun, which no scan covers, so nothing runs there (C20, C21).
    // Gone with none recorded, the check holds and names it.
    if (this.removing.includes(keyOf(covered)) && gone) throw new Error(`harness git: ${covered.workTree} is being removed`);
    if (!checked) return;
    if (this.files) throw new HarnessGitHeld(this.heldLine ?? this.line(this.files, "changed"));
    if (gone && keyOf(covered) !== keyOf(this.options.repo)) throw new Error(`harness git: ${covered.workTree} is gone`);
  }

  /** A guard or audit command timed out twice: held now, in memory, and recorded by the next write. */
  private timedOut(reason: string) {
    if (this.timeout !== reason) this.pending = [...this.pending, { event: "held", reason }];
    this.timeout = reason;
  }

  /** A turn's guard is open until it has closed (PO-8): a restart then trusts the saved state, not the current one. */
  setTurnOpen(open: boolean): Promise<void> { return this.op(async () => { this.write(() => { this.turnOpen = open; }); }); }

  /** Every covered repository's state, or the first thing that can't be inspected. */
  private async read(): Promise<{ state: Record<string, TrustedState>; problems: string[]; fatal: boolean }> {
    const state: Record<string, TrustedState> = {}, names = new Set<string>(), problems = new Set<string>(), files = new Map<string, string>();
    let fatal = false;
    for (const repo of this.repos) {
      // Every tuple's pointers, at startup, each check and an accept too, before any baseline is set from the scan (C20).
      // A worktree whose folder is gone isn't scanned, and its trusted state stands, compared again if the folder
      // comes back. Only a removal the record says began, which WSP-10 finishes and unregisters, leaves it unheld;
      // any other is held, naming the folder (C21).
      let pointers: TrustedState | undefined, gone = false;
      try {
        gone = keyOf(repo) !== keyOf(this.options.repo) && typeOf(repo.workTree) === undefined;
        if (!gone && typeOf(repo.gitDir) !== undefined) pointers = this.pointers(repo);
      } catch (error) {
        if (!(error instanceof PointerError || error instanceof Uninspectable)) throw error;
        problems.add(this.label(error.path));
      }
      if (gone) {
        if (!this.removing.includes(keyOf(repo))) problems.add(this.label(repo.workTree));
        state[keyOf(repo)] = this.trusted?.[keyOf(repo)] ?? {};
        continue;
      }
      const read = await readState(this.options.repo, repo, this.scanGit, this.options.limits, { env: this.options.env, files, index: this.options.reuse !== false });
      for (const label of pointers ? this.drift(pointers, read.state) : []) problems.add(label);
      state[keyOf(repo)] = read.state;
      for (const name of read.names) names.add(name);
      for (const problem of read.problems) problems.add(problem);
      fatal ||= read.fatal;
    }
    this.names = [...names].sort();
    return { state, problems: [...problems].sort(), fatal };
  }

  /**
   * What differs from the trusted state, with what couldn't be inspected. Where something couldn't be, a label
   * the scan didn't reach isn't counted as removed; after a fatal problem only the problem is named. Each
   * repository is compared with its own trusted state, and only the labels are merged, for the line (C13).
   */
  private compare(current: { state: Record<string, TrustedState>; problems: string[]; fatal: boolean }) {
    if (current.fatal || !this.trusted) return { files: current.problems, why: "can't be inspected" };
    const changed = new Set<string>();
    for (const key of new Set([...Object.keys(this.trusted), ...Object.keys(current.state)])) {
      const trusted = this.trusted[key] ?? {}, now = current.state[key] ?? {};
      // With a problem, a label missing now may only be unreached: it counts as unchanged.
      for (const file of changedFiles(trusted, current.problems.length ? { ...trusted, ...now } : now)) changed.add(file);
    }
    const files = [...new Set([...changed, ...current.problems])].sort();
    const why = !current.problems.length ? "changed" : changed.size ? "changed or can't be inspected" : "can't be inspected";
    return { files, why };
  }

  private label(path: string) { return new Scan(this.options.repo, this.options.gitFor).where(path); }

  private line(files: string[], why: string, how = "undo it to go on") { return `Shadow Army: harness git held · ${files.length ? `${files.join(", ")} ` : ""}${why} · ${how}`; }

  /** `files` with what is held already. */
  private merge(files: string[]) { return [...new Set([...this.files ?? [], ...files])].sort(); }

  /**
   * Fail closed: the hold stands in memory, with its event pending, before any write, and no failed write takes it
   * back; the first write that succeeds records both (C26, C29, C32). The same files held again add no event.
   */
  private raise(files: string[], why: string, how = "undo it to go on"): HoldCheck & { held: true } {
    const line = this.line(files, why, how);
    if (!this.files || this.files.join("\0") !== files.join("\0")) this.pending = [...this.pending, { event: "held", files, reason: why }];
    this.files = files; this.heldLine = line;
    return { held: true, files, line };
  }

  /** An inspection found `files`: held, and its outcome written, which ends the inspection (C31). */
  private found(files: string[], why: string): HoldCheck & { held: true } {
    const held = this.raise(files, why);
    this.write(() => { this.checking = false; }, [{ event: "inspected", files }]);
    return held;
  }

  /** `state` is the trusted one now, in one write with its audit rows: trusted, a release, the inspection's end (C37). */
  private trust(state: Record<string, TrustedState>, accepted = false) {
    const events: HoldEvent[] = [{ event: "trusted", hashes: flat(state) }];
    if (this.files) events.push({ event: "released", reason: accepted ? "accepted" : "undone" });
    if (!accepted) events.push({ event: "inspected" });
    this.write(() => { this.trusted = state; this.files = undefined; this.heldLine = undefined; this.checking = false; if (accepted) this.unverified = false; }, events);
  }

  /**
   * One operation in the queue (C31-C40), then its audit rows logged. If `work` throws, its error is the one
   * thrown, and the rows it left are logged quietly.
   */
  private op<T>(work: () => Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      let result: T;
      try { result = await work(); } catch (error) { try { await this.drain(); } catch { /* work's error wins */ } throw error; }
      await this.drain();
      return result;
    });
  }

  /**
   * Persist first (C23, C24): `change` is applied, `events` added to the pending audit rows, and the record
   * written, with nothing awaited between; if the write fails, every field is put back as it was, so the caller's
   * retry writes it again. What makes it more held is set before, not in `change`, so a failed write keeps it
   * (C27, C32). Nothing is logged here: a log that throws can't undo a state transition (C36). Every change to
   * what the record holds goes through here.
   */
  private write(change: () => void = () => {}, events: HoldEvent[] = []) {
    const before = { repos: this.repos, trusted: this.trusted, files: this.files, heldLine: this.heldLine, turnOpen: this.turnOpen, active: this.active,
      checking: this.checking, timeout: this.timeout, removing: this.removing, unverified: this.unverified, pending: this.pending };
    change();
    this.pending = [...this.pending, ...events];
    try { this.save(); } catch (error) { Object.assign(this, before); throw error; }
  }

  /**
   * The audit rows the record holds, logged once each, at the end of an operation (C29, C37). Only rows on disk:
   * after a failed write, the record is written first. A row whose log throws stays pending, and in the record,
   * for the next operation or a restart; the first error is thrown.
   */
  private async drain() {
    if (!this.pending.length) return;
    if (!this.recorded) this.save();
    // Each row awaited in order (C48): a row leaves the record only once its write is acknowledged. A timeout held
    // meanwhile adds a row, outside the queue, which stays for the next drain.
    const rows = this.pending, failed = new Set<HoldEvent>();
    let error: unknown, thrown = false;
    for (const event of rows) {
      try { await this.options.log?.(event); } catch (caught) { failed.add(event); if (!thrown) { thrown = true; error = caught; } }
    }
    const logged = failed.size < rows.length;
    this.pending = this.pending.filter((event) => !rows.includes(event) || failed.has(event));
    // The record still lists the logged rows until this write: a failure leaves that to the next, and a restart before it logs them again.
    if (logged) try { this.save(); } catch { /* left to the next write */ }
    if (thrown) throw error;
  }

  /** The last record; undefined when there is none, "unreadable" when one exists but can't be read or checked. */
  private load(): Persisted | "unreadable" | undefined {
    let text: string;
    try { text = readFileSync(this.options.statePath, "utf8"); } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
    }
    try { const record: unknown = JSON.parse(text); return valid(record) ? record : "unreadable"; } catch { return "unreadable"; }
  }

  /** Written whole: to a file beside it, then renamed over it. `recorded` says whether the record holds what memory does. */
  private save() {
    if (this.unverified || !this.trusted) { this.recorded = true; return; }
    const record: Persisted = { version: 2, repos: this.repos, trusted: this.trusted,
      ...(this.files ? { held: { files: this.files } } : {}), ...(this.turnOpen ? { turnOpen: true } : {}),
      ...(this.pending.length ? { unlogged: this.pending } : {}), ...(this.checking ? { checking: true } : {}),
      ...(this.active > 0 ? { running: true } : {}), ...(this.timeout ? { timeout: this.timeout } : {}),
      ...(this.removing.length ? { removing: this.removing } : {}) };
    const path = this.options.statePath, temp = `${path}.${process.pid}.tmp`;
    this.recorded = false;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, JSON.stringify(record));
    renameSync(temp, path);
    this.recorded = true;
  }
}
