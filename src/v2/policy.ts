// ARM-9's soldier policy: what each model may ever do is the owner's JSON, not code. This module only reads, checks
// and matches it, and narrows it by a delegate entry. Nothing here starts a soldier, shows a card or writes a file.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { allAdapters } from "../adapters/registry.js";

export const KINDS = ["build", "review", "research", "test"] as const;
export type Kind = (typeof KINDS)[number];

export interface PolicyEntry { readonly cli: string; readonly model: string; readonly kinds?: readonly Kind[]; readonly blocked?: true }
export interface Policy { readonly version: 1; readonly models: readonly PolicyEntry[] }

/** Where the policy came from: `default`, `environment` (inline JSON), or the file's absolute path. */
export type PolicySource = string;

export type PolicyLoad =
  | { readonly ok: true; readonly source: PolicySource; readonly hash: string; readonly policy: Policy }
  | { readonly ok: false; readonly source: PolicySource; readonly error: string };

/** The shipped default keeps v1's hard rules: agy never builds, grok never reviews (ARM-9; src/core/assign.ts). */
export const DEFAULT_POLICY_TEXT = JSON.stringify({
  version: 1,
  models: [
    ...["claude", "codex"].map((cli) => ({ cli, model: "*", kinds: KINDS })),
    { cli: "grok", model: "*", kinds: ["build", "research", "test"] },
    { cli: "agy", model: "*", kinds: ["review", "research", "test"] },
  ],
});

const TOP_FIELDS = new Set(["version", "models"]);
const ENTRY_FIELDS = new Set(["cli", "model", "kinds", "blocked"]);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The first problem with `value`, since any one fails the whole policy closed. */
function validate(value: unknown, adapters: ReadonlySet<string>): { policy: Policy } | { error: string } {
  if (!isRecord(value)) return { error: "the policy must be a JSON object" };
  for (const key of Object.keys(value)) if (!TOP_FIELDS.has(key)) return { error: `unknown field "${key}"` };
  if (value.version !== 1) return { error: `"version" must be 1` };
  const models = value.models;
  if (models === undefined) return { error: `"models" is missing` };
  if (!Array.isArray(models)) return { error: `"models" must be an array` };
  if (models.length === 0) return { error: `"models" is empty` };

  const entries: PolicyEntry[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of models.entries()) {
    const at = `models[${index}]`;
    if (!isRecord(raw)) return { error: `${at} must be an object` };
    for (const key of Object.keys(raw)) if (!ENTRY_FIELDS.has(key)) return { error: `${at} has an unknown field "${key}"` };
    const { cli, model, kinds, blocked } = raw;
    if (typeof cli !== "string" || cli === "") return { error: `${at} has no "cli"` };
    if (!adapters.has(cli)) return { error: `${at} names "${cli}", which is no adapter (${[...adapters].join(", ")})` };
    if (typeof model !== "string" || model === "") return { error: `${at} has no "model"` };
    const star = model.indexOf("*");
    if (star !== -1 && star !== model.length - 1) return { error: `${at} model "${model}" has "*" before its end` };
    const hasBlocked = Object.hasOwn(raw, "blocked");
    if (hasBlocked === Object.hasOwn(raw, "kinds")) return { error: `${at} (${cli} ${model}) needs exactly one of "kinds" and "blocked"` };
    if (hasBlocked && blocked !== true) return { error: `${at} (${cli} ${model}) has a "blocked" other than true` };
    let entry: PolicyEntry;
    if (hasBlocked) {
      entry = { cli, model, blocked: true };
    } else {
      if (!Array.isArray(kinds)) return { error: `${at} (${cli} ${model}) "kinds" must be an array` };
      if (kinds.length === 0) return { error: `${at} (${cli} ${model}) has an empty "kinds"` };
      for (const kind of kinds) {
        if (!(KINDS as readonly unknown[]).includes(kind)) return { error: `${at} (${cli} ${model}) has an unknown kind ${JSON.stringify(kind)}` };
      }
      entry = { cli, model, kinds: KINDS.filter((kind) => kinds.includes(kind)) };
    }
    const id = JSON.stringify([cli, model]);
    if (seen.has(id)) return { error: `${at} duplicates an earlier entry for ${cli} ${model}` };
    seen.add(id);
    entries.push(entry);
  }
  return { policy: { version: 1, models: entries } };
}

/** Checks policy text. Any error is the result: the caller refuses every soldier and never falls back to the default. */
export function parsePolicy(text: string, source: PolicySource, adapters: ReadonlySet<string> = adapterNames()): PolicyLoad {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return fail(source, `not valid JSON (${syntaxReason(e)})`);
  }
  const checked = validate(value, adapters);
  return "error" in checked ? fail(source, checked.error) : { ok: true, source, hash: sha256(text), policy: checked.policy };
}

/**
 * Review 272 C2: V8's message for some syntax errors quotes a fragment of the text it read (`Unexpected token 'c', "...model":cla"... is not valid
 * JSON`), and policy text is the owner's, so it must not reach a terminal, a transcript or the log. This keeps the reason (from a fixed list)
 * and the place V8 gives (`at position 7 (line 1 column 8)`), and nothing it quoted.
 */
const SYNTAX_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Unexpected end/, "unexpected end of input"], [/^Unterminated string/, "unterminated string"], [/^Bad control character/, "bad control character in a string"],
  [/^Bad escaped character/, "bad escape in a string"], [/^Expected double-quoted property name/, "expected a double-quoted property name"],
  [/^Expected property name/, "expected a property name"], [/^Expected ':'/, "expected a colon"], [/^Expected ',' or '}'/, "expected a comma or closing brace"],
  [/^Expected ',' or ']'/, "expected a comma or closing bracket"], [/^Unexpected non-whitespace character after JSON/, "unexpected text after the JSON"],
  [/^Unexpected token|^Unexpected (?:number|string)/, "unexpected character"], [/^(?:No number|Unterminated fractional|Exponent part)/, "bad number"],
];
function syntaxReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const at = /\bat position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(message);
  const where = at ? ` at position ${at[1]}${at[2] ? ` (line ${at[2]} column ${at[3]})` : ""}` : "";
  return `${SYNTAX_REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? "syntax error"}${where}`;
}

const fail = (source: PolicySource, error: string): PolicyLoad => ({ ok: false, source, error: `soldier policy (${source}): ${error}` });
const adapterNames = (): ReadonlySet<string> => new Set(allAdapters().map((adapter) => adapter.id));

/** `C:\x` or `C:/x`, or a UNC or device path (`\\server\share`, `\\?\C:\x`). `\x` and `C:x` read from the current drive. */
const WINDOWS_FULL_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

/** Whether `path` names one file wherever the process starts; a path left to the current folder or drive does not. */
export function isFullyQualified(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" ? WINDOWS_FULL_PATH.test(path) : posix.isAbsolute(path);
}

export interface LoadOptions {
  readonly readFile?: (path: string) => string;
  readonly adapters?: ReadonlySet<string>;
  /** Tests only. */ readonly defaultText?: string;
  /** Tests only: the system whose path rules apply. */ readonly platform?: NodeJS.Platform;
}

/**
 * ARM-9 Source: `SHADOW_POLICY` is inline JSON when its first non-space character is `{`, otherwise a fully qualified path;
 * unset means the shipped default. A path left to the current folder or drive (`policy.json`, and on Windows `\policy.json`
 * and `C:policy.json`), an empty value or an unreadable file is an error, never the default.
 */
export function loadPolicy(env: Readonly<Record<string, string | undefined>>, options: LoadOptions = {}): PolicyLoad {
  const adapters = options.adapters ?? adapterNames();
  const value = env.SHADOW_POLICY;
  if (value === undefined) return parsePolicy(options.defaultText ?? DEFAULT_POLICY_TEXT, "default", adapters);
  const trimmed = value.trim();
  if (trimmed === "") return fail("environment", "SHADOW_POLICY is empty");
  if (trimmed.startsWith("{")) return parsePolicy(value, "environment", adapters);
  if (!isFullyQualified(trimmed, options.platform)) {
    // Review 272 C2: JSON the owner quoted or wrapped (cmd keeps quotes) is policy text, not a path: it is never the source label.
    return fail(/^["'[]|[{"]/.test(trimmed) ? "environment" : trimmed, `SHADOW_POLICY is not a fully qualified path (a relative path, or on Windows one with no drive, reads whatever the current folder or drive holds); give the whole path or inline JSON`);
  }
  let text: string;
  try {
    text = (options.readFile ?? ((path) => readFileSync(path, "utf8")))(trimmed);
  } catch (e) {
    return fail(trimmed, `cannot be read (${(e as Error).message})`);
  }
  return parsePolicy(text, trimmed, adapters);
}

export type Match =
  | { readonly ok: true; readonly entry: PolicyEntry; readonly kinds: readonly Kind[] }
  | { readonly ok: false; readonly reason: string; readonly blocked: boolean; readonly entry?: PolicyEntry };

const describeEntry = (entry: PolicyEntry): string => `soldier policy entry ${entry.cli} ${entry.model}`;

/**
 * ARM-9 Matching: the exact model name first, then the longest `*` prefix. A soldier with no model matches only its
 * CLI's `*` entry. A blocked entry refuses; no match refuses.
 */
export function matchSoldier(policy: Policy, cli: string, model?: string): Match {
  const own = policy.models.filter((entry) => entry.cli === cli);
  let best: PolicyEntry | undefined;
  if (model !== undefined && model !== "") {
    best = own.find((entry) => entry.model === model);
    if (!best) {
      let length = -1;
      for (const entry of own) {
        if (!entry.model.endsWith("*")) continue;
        const prefix = entry.model.slice(0, -1);
        if (model.startsWith(prefix) && prefix.length > length) { best = entry; length = prefix.length; }
      }
    }
  } else {
    best = own.find((entry) => entry.model === "*");
  }
  const named = model === undefined || model === "" ? `${cli} (no model)` : `${cli} ${model}`;
  if (!best) return { ok: false, blocked: false, reason: `no soldier policy entry matches ${named}` };
  if (best.blocked) return { ok: false, blocked: true, entry: best, reason: `${describeEntry(best)} blocks ${named}` };
  return { ok: true, entry: best, kinds: best.kinds ?? [] };
}

/** A soldier's `orchestratorDelegate.md` entry: it can only narrow the policy. */
export interface DelegateEntry { readonly roles: readonly string[]; readonly forbidden?: readonly string[]; readonly write: boolean }

export type Resolved =
  | {
      readonly ok: true;
      readonly entry: PolicyEntry;
      readonly kinds: readonly Kind[];
      readonly readOnly: boolean;
      /** Which file keeps it read-only: the policy (ARM-6's snapshot) or the delegate file (ARM-8). */
      readonly readOnlyBy: "policy" | "delegate" | undefined;
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly reason: string; readonly blocked: boolean; readonly entry?: PolicyEntry };

/**
 * A soldier's kinds: the policy entry's, less `forbidden`, less any kind its delegate roles omit, and less build
 * when `write` is false. A delegate entry never adds a kind. Where it allows one the policy doesn't, the narrower
 * rule holds and a note names both files: the delegate file and the policy's `source` (M2-AC13).
 */
export function resolveSoldier(
  policy: Policy,
  soldier: { readonly key: string; readonly cli: string; readonly model?: string },
  delegate: DelegateEntry,
  source: PolicySource,
): Resolved {
  const match = matchSoldier(policy, soldier.cli, soldier.model);
  if (!match.ok) return match;
  const forbidden = new Set(delegate.forbidden ?? []);
  const roles = new Set(delegate.roles);
  const delegateAllows = (kind: Kind): boolean => roles.has(kind) && !forbidden.has(kind) && (kind !== "build" || delegate.write);
  const kinds = match.kinds.filter(delegateAllows);

  const notes: string[] = [];
  const entryName = `${describeEntry(match.entry)} (${source})`;
  for (const kind of KINDS) {
    const allows = kind === "build" ? delegate.write && !forbidden.has(kind) : delegateAllows(kind);
    if (allows && !match.kinds.includes(kind)) {
      notes.push(`${soldier.key}: orchestratorDelegate.md allows ${kind}, but the ${entryName} doesn't, so the policy holds and it takes no ${kind}`);
    }
  }
  const policyBuilds = match.kinds.includes("build");
  if (policyBuilds && !kinds.includes("build")) {
    const why = !delegate.write ? "write: false" : forbidden.has("build") ? "build forbidden" : "no build role";
    notes.push(`${soldier.key}: the ${entryName} gives it build, but orchestratorDelegate.md says ${why}, so it is read-only`);
  }
  const readOnly = !kinds.includes("build");
  return { ok: true, entry: match.entry, kinds, readOnly, readOnlyBy: readOnly ? (policyBuilds ? "delegate" : "policy") : undefined, notes };
}
