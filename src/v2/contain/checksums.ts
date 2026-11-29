// The SHA-256 of each file that ships for containment, and the check made before each run (spec v2
// PO-13, PO-14 step 2, PO-20). `scripts/write-checksums.mjs` writes the sums into this module's
// compiled code at build; the source holds none, so a checkout that wasn't built refuses every file.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Failure } from "./messages.js";

/** Every file checked before a run, relative to the package root (PO-12; PO-19's script and DLL). */
export const SHIPPED = [
  "native/linux-x64/sa-contain",
  "native/linux-arm64/sa-contain",
  "native/darwin/sa-contain",
  "native/windows/sa-contain.ps1",
  "native/windows/SaContain.dll",
] as const;

export type Shipped = (typeof SHIPPED)[number];

/** The string literal the build script replaces; keep it the only one of its kind in this file. */
export const MARKER = "sa-checksums:";

const DIGEST = /^[0-9a-f]{64}$/;

/** Parses the recorded sums, keeping only shipped names with well-formed digests. */
export function parseRecorded(literal: string): Readonly<Record<string, string>> {
  const sums: Record<string, string> = Object.create(null);
  if (!literal.startsWith(MARKER)) return Object.freeze(sums);
  let parsed: unknown;
  try {
    parsed = JSON.parse(literal.slice(MARKER.length));
  } catch {
    return Object.freeze(sums);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return Object.freeze(sums);
  for (const name of SHIPPED) {
    const value = Object.hasOwn(parsed, name) ? (parsed as Record<string, unknown>)[name] : undefined;
    if (typeof value === "string" && DIGEST.test(value)) sums[name] = value;
  }
  return Object.freeze(sums);
}

/** The sums written at build. In source, and in a checkout built without the script, there are none. */
export const CHECKSUMS = parseRecorded("sa-checksums:{}");

/** The installed package's root: the post office runs the files from there, never from a copy (PO-13). */
export const PACKAGE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export interface VerifyOptions {
  root?: string;
  sums?: Readonly<Record<string, string>>;
  read?: (path: string, options: { signal?: AbortSignal }) => Promise<Uint8Array>;
  /** PO-14's 10-second limit: an aborted check stops reading and fails. */
  signal?: AbortSignal;
}

/**
 * PO-14 step 2: each file's SHA-256 against the one in this module. Hashes every time it is called,
 * with no cache, so a file replaced under a running post office is refused at its next run (PO-13).
 * Returns the first failure, or null when every file matches. A file swapped between this check and
 * its run is not caught here; the check guards against an update, not a racing local writer.
 */
export async function verifyShipped(files: readonly Shipped[], options: VerifyOptions = {}): Promise<Failure | null> {
  const { root = PACKAGE_ROOT, sums = CHECKSUMS, read = readFile, signal } = options;
  for (const file of files) {
    // Nothing unrecorded ever runs; a build that skipped write-checksums says so.
    if (!Object.hasOwn(sums, file)) return { cause: "cannot-run", detail: `${file} has no recorded checksum` };
    let bytes: Uint8Array;
    try {
      signal?.throwIfAborted();
      bytes = await read(join(root, file), { signal });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const detail = signal?.aborted ? `${file}'s checksum check was stopped`
        : code === "ENOENT" ? `${file} is missing` : `${file} can't be read (${code ?? String(err)})`;
      return { cause: "cannot-run", detail };
    }
    if (sha256(bytes) !== sums[file]) return { cause: "changed", file };
  }
  return null;
}
