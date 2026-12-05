import { execFile } from "node:child_process";
import { resolveGit } from "./harness.js";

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

/** One run of `file --version`: its output, or the error (`killed` set by Node when the timeout ended it). */
export type VersionExec = (file: string, args: string[], options: { timeout: number; windowsHide: boolean }) => Promise<string>;

const execVersion: VersionExec = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

/** A cold, virus-scanned Windows git can take a while to start; two tries of 20 s each bound the wait at 40 s. */
export const VERSION_TIMEOUT_MS = 20_000;
export const VERSION_ATTEMPTS = 2;

/**
 * `git --version` run from exactly `git`, an absolute path. A timeout is tried once more (review 248 C2); any other
 * failure (git missing, not runnable) is final, since a second try would end the same way.
 */
export async function readGitVersionOutput(git: string, exec: VersionExec = execVersion, timeout = VERSION_TIMEOUT_MS, attempts = VERSION_ATTEMPTS): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try { return await exec(git, ["--version"], { timeout, windowsHide: true }); } catch (error) {
      const timedOut = (error as { killed?: boolean }).killed === true;
      if (!timedOut || attempt >= attempts) throw timedOut ? new Error(`git --version took longer than ${timeout / 1000} s, ${attempt} ${attempt === 1 ? "time" : "times"}`, { cause: error }) : error;
    }
  }
}

/**
 * Checks the version of the git the harness runs (review 248 C1): the one `resolveGit` picks on PATH outside the working
 * tree, run by its absolute path, never a bare `git` that the OS may find in the current folder. Fails closed when none is found.
 */
export async function requireHarnessGit(minimum: string, workTree: string, pathValue: string = process.env.PATH ?? "", exec?: VersionExec): Promise<void> {
  const git = resolveGit(pathValue, [workTree]).git;
  if (!git) throw new Error(`git ${minimum} or newer is needed and git can't be run: git was not found in any fully qualified PATH entry outside the repository`);
  await requireGit(minimum, () => readGitVersionOutput(git, exec));
}

/**
 * Fails with one line naming the git found and the git needed when git is older than `minimum` or its output can't be read
 * (fail closed, quoting what it printed). Install or update git to at least `minimum`.
 */
export async function requireGit(minimum: string, read: () => Promise<string>): Promise<void> {
  let output: string;
  try { output = (await read()).trim(); } catch (error) { throw new Error(`git ${minimum} or newer is needed and git can't be run: ${(error as Error).message}`); }
  const found = parseGitVersion(output);
  if (!found) throw new Error(`git ${minimum} or newer is needed and this git's version can't be read; it printed: ${output.slice(0, 200)}`);
  if (!gitAtLeast(found, minimum)) throw new Error(`git ${minimum} or newer is needed (the first to read a file by the commit's own attributes, --attr-source); found ${found.join(".")}; update git`);
}
