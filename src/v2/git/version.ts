import { execFile } from "node:child_process";

/** The numeric version in `git --version` output (`2.47.1.windows.1`, `2.39.5 (Apple Git-154)`, `2.43.0`), or undefined when none is there. */
export function parseGitVersion(output: string): number[] | undefined {
  const found = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  return found ? [Number(found[1]), Number(found[2]), Number(found[3] ?? 0)] : undefined;
}

/** True when `found` (from `parseGitVersion`) is at least `minimum` (`"2.41"`). */
export function gitAtLeast(found: readonly number[], minimum: string): boolean {
  const need = minimum.split(".").map(Number);
  for (let i = 0; i < need.length; i++) {
    const have = found[i] ?? 0;
    if (have !== need[i]) return have > need[i]!;
  }
  return true;
}

/** `git --version` as the process's own git prints it; rejects when git can't run. */
export function readGitVersionOutput(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["--version"], { windowsHide: true, timeout: 10_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/**
 * Fails with one line naming the git found and the git needed when git is older than `minimum` or its output can't be read
 * (fail closed, quoting what it printed). Install or update git to at least `minimum`.
 */
export async function requireGit(minimum: string, read: () => Promise<string> = readGitVersionOutput): Promise<void> {
  let output: string;
  try { output = (await read()).trim(); } catch (error) { throw new Error(`git ${minimum} or newer is needed and git can't be run: ${(error as Error).message}`); }
  const found = parseGitVersion(output);
  if (!found) throw new Error(`git ${minimum} or newer is needed and this git's version can't be read; it printed: ${output.slice(0, 200)}`);
  if (!gitAtLeast(found, minimum)) throw new Error(`git ${minimum} or newer is needed (the first to read a file by the commit's own attributes, --attr-source); found ${found.join(".")}; update git`);
}
