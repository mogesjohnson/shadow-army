// ARM-7: the trust card's rows, as `sa live` and the mod both read them. One definition, so the same card has the same
// identity everywhere (review 193, F9). It imports nothing, because the mod's hook bundles it.
//
// A file row carries its file's full SHA-256. A `gone` row (a file that was trusted and is now missing) carries the hash
// last trusted for it, or "" when none is recorded, as the post office's `raiseCard` writes it (`file.hash ?? last ?? ""`).
// `new` and `changed` rows always carry a full hash. The `trust` request sends every file row's hash in row order,
// "" included, and the post office accepts exactly that list.

export type TrustRow =
  | { kind: "file"; name: string; state: "new" | "changed" | "gone"; hash: string; soldier?: string }
  | { kind: "soldier"; name: string; cli: string; model: string; autonomy: string }
  | { kind: "server"; file: string; name: string; target: string };

/** The five policy files, as `src/v2/trust.ts` names them; trustRows.test.ts checks the two lists agree. */
export const TRUST_FILE_NAMES: readonly string[] = ["shadow.config.json", "orchestratorDelegate.md", "rules.md", "agent.md", ".mcp.json"];

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function isTrustRow(value: unknown): value is TrustRow {
  const row = value as Record<string, unknown> | null;
  if (!row || typeof row !== "object") return false;
  if (row.kind === "file") {
    const { name, state, hash } = row;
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
