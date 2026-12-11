// Review 272 C1 and C2: one policy start line as a terminal or the transcript shows it. Shared by `sa live`, the Ink fold
// and the Claude Code mod's hook, so the three bound a line the same way. Imports only the placeholder function (SEC-6).
import { sanitize } from "./sanitize.js";

export const POLICY_LINE_MAX = 200;
/** Where a too-long line is cut when no path can be shortened: the start stays, then the end, where the decision is. */
const HEAD = 110;

/** A failed load's line starts `soldier policy (<source>): `; the source may itself hold parentheses and spaces. */
const SOURCE = /^soldier policy \((.+?)\): /;

/** Review 276 C5: the source path, wherever the line repeats it (a missing-file error names it twice), by its file name only. */
function shortenSource(line: string): string {
  const source = SOURCE.exec(line)?.[1];
  const name = source && /[\\/]([^\\/]+)[\\/]*$/.exec(source)?.[1];
  return source && name ? line.split(source).join(`…/${name}`) : line;
}

/**
 * On one line, controls as placeholders, at most 200 characters. A line too long gives up its source path (a failed load's
 * `soldier policy (<path>)`, wherever it is repeated, as in a missing-file error) and then a path in parentheses (the policy
 * file) for the file name, so the reason and the decision the line ends with stay; a line still too long keeps its first 110
 * characters and its last 89 around a `…`.
 */
export function boundPolicyLine(message: string): string {
  let line = sanitize(message).replace(/\s+/g, " ").trim();
  if (line.length > POLICY_LINE_MAX) line = shortenSource(line);
  if (line.length > POLICY_LINE_MAX) line = line.replace(/\((?:[A-Za-z]:|[\\/])[^()]*?[\\/]([^\\/()]+)\)/g, "(…/$1)");
  return line.length > POLICY_LINE_MAX ? `${line.slice(0, HEAD)}…${line.slice(HEAD + 1 - POLICY_LINE_MAX)}` : line;
}
