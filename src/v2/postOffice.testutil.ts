import { mkdtempSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import { PostOffice, type OfficeEvent } from "./postOffice.js";
import { credential, factory, roster } from "./fixture-main.testutil.js";

// WSP-11: snapshots go outside the folder; these tests keep theirs in a folder of their own in the home.
export const snapshots = mkdtempSync(join(homedir(), ".sa-test-snapshots-"));
process.env.SHADOW_ARMY_SNAPSHOTS = snapshots;
export const offices: PostOffice[] = [];
export const repos: ReturnType<typeof makeRepo>[] = [];
export async function setup(onSend?: (text: string, repo: ReturnType<typeof makeRepo>) => void) {
  const repo = makeRepo(); repos.push(repo);
  repo.write("src/a.ts", "owner's uncommitted work\n");
  const events: OfficeEvent[] = [];
  const deliveries: string[] = [];
  const responses: unknown[] = [];
  const office = await PostOffice.create({ cwd: repo.dir, credential, roster, channelFactory: (options) => {
    const native = factory(options);
    return { send(text) { deliveries.push(text); onSend?.(text, repo); return native.send(text); }, interrupt: () => native.interrupt(), respondApproval: (id, response) => { responses.push(response); return native.respondApproval(id, response); }, close: () => native.close() };
  }, onEvent: (event) => events.push(event) });
  offices.push(office);
  return { repo, office, events, deliveries, responses };
}

/** The hooks every post office test file needs: the snapshot folder's removal, and closing each office and repo a test made. */
export function useOfficeHooks(): void {
  afterAll(() => rmSync(snapshots, { recursive: true, force: true }));
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(offices.splice(0).map((office) => office.close()));
    repos.splice(0).forEach((repo) => repo.cleanup());
  });
}

/** Puts a file where the logs folder belongs, once the office's queued log writes are done: one of them would make the folder again. */
export async function breakLogs(office: PostOffice, dir: string): Promise<void> {
  const queue = office as unknown as { logPending: Promise<void> };
  for (let pending = queue.logPending; ; pending = queue.logPending) { await pending; if (pending === queue.logPending) break; }
  await rm(dir, { recursive: true, force: true });
  await writeFile(dir, "not a folder");
}

/** `log_failed` notices for session logs. The harness hold records to the office log, which a broken folder fails too (C32). */
export function sessionLogFailures(events: OfficeEvent[]): OfficeEvent[] {
  return events.filter((event) => event.type === "log_failed" && (event.data as { log: string }).log !== "post-office");
}
