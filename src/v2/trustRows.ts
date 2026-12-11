// ARM-7: the trust card's rows, as `sa live` and the mod both read them. One definition, so the same card has the same
// identity everywhere (review 193, F9). It imports nothing, because the mod's hook bundles it.
//
// A file row carries its file's full SHA-256. A `gone` row (a file that was trusted and is now missing) carries the hash
// last trusted for it, or "" when none is recorded, as the post office's `raiseCard` writes it (`file.hash ?? last ?? ""`).
// `new` and `changed` rows always carry a full hash. The `trust` request sends every file row's hash in row order,
// "" included, and the post office accepts exactly that list.

// The soldier policy (ARM-9) is one more file row, named SOLDIER_POLICY, so every hash list and card identity that reads
// file rows counts it. It is never `gone`, and it carries its `source` (the path, or `environment` for inline JSON) and
// each soldier whose kinds differ from the default policy's (`changes`). Draw it with `policyRowLines`.

/** One soldier whose policy kinds differ from the default policy's, as in `Tusk · agy · gemini-x · build added`. */
export interface PolicyChange { soldier: string; cli: string; model: string; change: string }

export type TrustRow =
  | { kind: "file"; name: string; state: "new" | "changed" | "gone"; hash: string; soldier?: string; source?: string; changes?: PolicyChange[] }
  | { kind: "soldier"; name: string; cli: string; model: string; autonomy: string }
  | { kind: "server"; file: string; name: string; target: string };

/** The seven policy files, as `src/v2/trust.ts` names them (with `/`); trustRows.test.ts checks the two lists agree. */
export const TRUST_FILE_NAMES: readonly string[] = ["shadow.config.json", "orchestratorDelegate.md", "rules.md", "agent.md", ".mcp.json", ".claude/settings.json", ".claude/settings.local.json"];

/** The name the trust store keeps the soldier policy's accepted hashes under, whatever its source (ARM-9). */
export const SOLDIER_POLICY = "soldier policy";

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isChange = (value: unknown): value is PolicyChange => {
  const change = value as Record<string, unknown> | null;
  return !!change && typeof change === "object" && isText(change.soldier) && isText(change.cli) && isText(change.model) && isText(change.change);
};

export function isTrustRow(value: unknown): value is TrustRow {
  const row = value as Record<string, unknown> | null;
  if (!row || typeof row !== "object") return false;
  if (row.kind === "file") {
    const { name, state, hash } = row;
    if (name === SOLDIER_POLICY) {
      const changes = row.changes === undefined || (Array.isArray(row.changes) && row.changes.every(isChange));
      return (state === "new" || state === "changed") && typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && isText(row.source) && changes && row.soldier === undefined;
    }
    if (row.source !== undefined || row.changes !== undefined) return false;
    const known = isText(name) && TRUST_FILE_NAMES.includes(name) && (row.soldier === undefined || isText(row.soldier));
    if (!known || typeof hash !== "string") return false;
    if (state === "gone") return /^([0-9a-f]{64})?$/.test(hash);
    return (state === "new" || state === "changed") && /^[0-9a-f]{64}$/.test(hash);
  }
  if (row.kind === "soldier") return isText(row.name) && isText(row.cli) && isText(row.model) && isText(row.autonomy);
  return row.kind === "server" && isText(row.file) && isText(row.name) && isText(row.target);
}

/** What the `trust` request sends: each file row's hash, in row order. */
export const trustHashes = (rows: readonly TrustRow[]): string[] => rows.flatMap((row) => row.kind === "file" ? [row.hash] : []);

/**
 * The soldier policy row's lines, as ARM-9 gives them: its source, `new` or `changed` and the first 12 hex digits of its
 * hash, once per soldier whose kinds differ from the default's, or alone when none does. `escape` is the caller's
 * (SEC-6): this file imports nothing.
 */
export function policyRowLines(row: Extract<TrustRow, { kind: "file" }>, escape: (text: string) => string): string[] {
  const head = [SOLDIER_POLICY, escape(row.source ?? ""), row.state, row.hash.slice(0, 12)];
  const changes = row.changes ?? [];
  if (changes.length === 0) return [head.join(" \u{b7} ")];
  return changes.map((one) => [...head, ...[one.soldier, one.cli, one.model, one.change].map(escape)].join(" \u{b7} "));
}
