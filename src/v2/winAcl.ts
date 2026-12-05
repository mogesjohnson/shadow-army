import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { posixInspect, type FolderFacts } from "./snapshot.js";

/** One folder's owner SID and access rules, as `Get-Acl` reads them; `rights` is the FileSystemRights mask. */
export interface AclFolder { path: string; owner: string; rules: { sid: string; allow: boolean; rights: number; inheritOnly: boolean }[] }
export interface AclRead { user: string; folders: AclFolder[] }
export type AclReader = (paths: string[]) => AclRead;
/** The same read, which may take its time: the trust store's check awaits it, so it never blocks the event loop. */
export type AsyncAclReader = (paths: string[]) => AclRead | Promise<AclRead>;

const SYSTEM = "S-1-5-18", ADMINISTRATORS = "S-1-5-32-544", TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const TRUSTED = new Set([SYSTEM, ADMINISTRATORS, TRUSTED_INSTALLER]);
/** Rights that let a holder delete, rename or re-permission a folder or its entries: DeleteChild, Delete, WriteDAC, WriteOwner, GenericAll. */
const REPLACE = 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000;
/** Rights that let a holder add entries: WriteData (add file), AppendData (add folder), GenericWrite. */
const CREATE = 0x2 | 0x4 | 0x40000000;

const SCRIPT = `$ErrorActionPreference='Stop'
$folders = @(foreach ($p in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) { $a = Get-Acl -LiteralPath $p
  [pscustomobject]@{ path = $p; owner = $a.GetOwner([Security.Principal.SecurityIdentifier]).Value
    rules = @($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{
      sid = $_.IdentityReference.Value; allow = ($_.AccessControlType -eq 'Allow'); rights = [long]$_.FileSystemRights
      inheritOnly = (([int]$_.PropagationFlags -band 2) -ne 0) } }) } })
[pscustomobject]@{ user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; folders = $folders } | ConvertTo-Json -Depth 5 -Compress`;

const shellPath = () => join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const shellArgs = () => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")];

/**
 * What PowerShell wrote to standard error, as one short line. With no console, it writes errors as CLIXML (`#< CLIXML`
 * and `<S S="Error">` strings with `_x000D__x000A_` for a line break); this keeps their text and nothing else.
 */
export function aclFailure(stderr: string): string {
  const text = stderr.startsWith("#< CLIXML") ? [...stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((match) => match[1]).join("") : stderr;
  const plain = text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  return plain.length > 300 ? `${plain.slice(0, 300)}...` : plain;
}
const failure = (what: string, stderr: unknown) => new Error(`Get-Acl ${what}${typeof stderr === "string" && aclFailure(stderr) ? `: ${aclFailure(stderr)}` : ""}`);

/** Reads the folders' owners and ACLs with Windows PowerShell's `Get-Acl`; the paths go in on stdin, never in the script. It blocks the caller, so only the snapshot root's check uses it. */
export const readAcls: AclReader = (paths) => {
  let out: string;
  try {
    // stderr is piped, not left to the terminal, and kept for the error.
    out = execFileSync(shellPath(), shellArgs(), { input: JSON.stringify(paths), encoding: "utf8", timeout: 20_000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) { throw failure("failed", (error as { stderr?: unknown }).stderr || (error as Error).message); }
  return JSON.parse(out) as AclRead;
};

/** The same read without blocking the event loop (the trust store's, which checks on every gate). A failure's message carries PowerShell's own error text. */
export const readAclsAsync: AsyncAclReader = async (paths) => {
  let stdout: string;
  try {
    ({ stdout } = await execa(shellPath(), shellArgs(), { input: JSON.stringify(paths), timeout: 20_000, windowsHide: true, reject: true }));
  } catch (error) {
    const failed = error as { stderr?: unknown; timedOut?: boolean; shortMessage?: string };
    throw failure(failed.timedOut ? "timed out" : "failed", failed.stderr || failed.shortMessage);
  }
  try { return JSON.parse(stdout) as AclRead; } catch { throw failure("answered with something that is not JSON", ""); }
};

const key = (path: string) => path.toLowerCase();
function checkedUser(result: AclRead): string {
  if (typeof result?.user !== "string" || !result.user.startsWith("S-1-") || !Array.isArray(result.folders)) throw new Error("the folders' owners and permissions could not be read");
  return result.user;
}
function judge(folder: AclFolder, user: string, mask: number): FolderFacts {
  if (typeof folder?.path !== "string" || typeof folder.owner !== "string" || !Array.isArray(folder.rules)) throw new Error(`the owner and permissions of ${JSON.stringify(folder?.path)} could not be read`);
  const owner = folder.owner === user ? "owner" : TRUSTED.has(folder.owner) ? "trusted" : "other";
  const writableByOthers = folder.rules.some((rule) => rule.allow && !rule.inheritOnly && rule.sid !== user && !TRUSTED.has(rule.sid) && (rule.rights & mask) !== 0);
  return { owner, writableByOthers };
}
/**
 * The facts of each path, in the order given, read in one call. Another user may hold no right to replace, add to or
 * (for a file) change any of them. A path not read, or anything unreadable, throws (fail closed).
 */
export async function aclFacts(paths: string[], read: AsyncAclReader = readAclsAsync): Promise<FolderFacts[]> {
  const result = await read(paths);
  const user = checkedUser(result);
  const found = new Map(result.folders.map((folder) => [key(String(folder?.path)), folder]));
  return paths.map((path) => {
    const folder = found.get(key(path));
    if (!folder) throw new Error(`the owner and permissions of ${path} were not read`);
    return judge(folder, user, REPLACE | CREATE);
  });
}
/**
 * WSP-11's facts on Windows. The first folder asked (the deepest that exists) and every folder above it are read in one
 * call. Another user may hold no right to replace any of them, nor to add entries to the first, where the snapshots go.
 * The current user, SYSTEM, Administrators and TrustedInstaller are trusted. Anything unreadable throws (fail closed).
 */
export function windowsInspector(read: AclReader = readAcls): (dir: string) => FolderFacts {
  let known: Map<string, FolderFacts> | undefined;
  return (dir) => {
    if (!known) {
      const chain: string[] = [];
      for (let at = dir, past = ""; at !== past; past = at, at = dirname(at)) chain.push(at);
      const result = read(chain);
      const user = checkedUser(result);
      known = new Map();
      for (const folder of result.folders) {
        const deepest = key(String(folder?.path)) === key(dir);
        const facts = judge(folder, user, deepest ? REPLACE | CREATE : REPLACE);
        known.set(key(folder.path), facts);
      }
    }
    const facts = known.get(key(dir));
    if (!facts) throw new Error(`the owner and permissions of ${dir} were not read`);
    return facts;
  };
}

/** The snapshot root's inspector for this platform: a fresh one per check, so nothing read is reused later. */
export const platformInspect = (platform: NodeJS.Platform = process.platform, read?: AclReader) => (platform === "win32" ? windowsInspector(read) : posixInspect);
