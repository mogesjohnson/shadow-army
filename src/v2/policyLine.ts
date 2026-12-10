// Review 272 C1 and C2: one policy start line as a terminal or the transcript shows it. Shared by `sa live`, the Ink fold
// and the Claude Code mod's hook, so the three bound a line the same way. Imports only the placeholder function (SEC-6).
import { sanitize } from "./sanitize.js";

export const POLICY_LINE_MAX = 200;
/** Where a too-long line is cut when no path can be shortened: the start stays, then the end, where the decision is. */
const HEAD = 110;

/**
 * On one line, controls as placeholders, at most 200 characters. A path in parentheses (the policy file) gives way to its file
 * name first, so the decision the line ends with stays; a line still too long (a path with parentheses, a path twice, as in
 * a missing-file error) keeps its first 110 characters and its last 89 around a `…`.
 */
export function boundPolicyLine(message: string): string {
  let line = sanitize(message).replace(/\s+/g, " ").trim();
  if (line.length > POLICY_LINE_MAX) line = line.replace(/\((?:[A-Za-z]:|[\\/])[^()]*?[\\/]([^\\/()]+)\)/g, "(…/$1)");
  return line.length > POLICY_LINE_MAX ? `${line.slice(0, HEAD)}…${line.slice(HEAD + 1 - POLICY_LINE_MAX)}` : line;
}
