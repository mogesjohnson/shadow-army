// ARM-9 / M2-AC13 (first and fourth bullets, the start half): the soldier policy loaded at start raises the one trust card
// beside the folder's files, and no soldier starts before it is accepted. Fake channels and a trust home of the test's own.
// Not covered here: the renderers (#223), the snapshot and read-violation parts (AC12), and macOS.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRoster } from "../core/roster.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { credential } from "./fixture-main.testutil.js";
import { loadPolicy } from "./policy.js";
import { PostOffice, TrustNeeded, type OfficeEvent } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";
import { accept, gitCommonDir, readRecord, sha256, type PolicyFile } from "./trust.js";

useOfficeHooks();
const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))); });

const DELEGATE = "---\nsoldiers:\n  scout:\n    roles: [review]\n    write: false\n  tank:\n    roles: [build]\n---\nguide\n";
const CONFIG = JSON.stringify({ soldiers: { scout: { cli: "claude", model: "m1" }, tank: { cli: "claude", model: "m2" } } });
const inline = (kinds: string[]) => JSON.stringify({ version: 1, models: [{ cli: "claude", model: "*", kinds }] });
const SOLDIER_POLICY = "soldier policy";

/** One office over `repoDir` and the shared trust home; `policy` is `SHADOW_POLICY` as the start reads it. */
async function open(repoDir: string, home: string, policy: string) {
  const started: ChannelOptions[] = [];
  const events: OfficeEvent[] = [];
  const stub = (options: ChannelOptions): NativeChannel => {
    started.push(options);
    return { async send() { return { status: "completed", text: "ok", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
  };
  const office = await PostOffice.create({ cwd: repoDir, credential, channelFactory: stub, trustHome: home, restartDelaysMs: [0, 0, 0], policy: loadPolicy({ SHADOW_POLICY: policy }), onEvent: (event) => events.push(event) });
  offices.push(office);
  return { office, started, events };
}
const TEXT: Record<PolicyFile, string> = { "shadow.config.json": CONFIG, "orchestratorDelegate.md": DELEGATE, "agent.md": "" };
/**
 * A folder and its office. `accepted` seeds the trust record as an earlier start's acceptance left it: the folder's files
 * and each policy text, as another working tree (a second office on one folder runs the earlier-trees sweep, not this file's matter).
 */
async function folder(policy: string, accepted: string[] = [], text: Record<PolicyFile, string> = TEXT) {
  const repo = makeRepo({ "README.md": "x\n", ...text }); repos.push(repo);
  const home = await mkdtemp(join(homedir(), ".sa-test-policy-card-home-")); homes.push(home);
  for (const earlier of accepted) {
    const current = [...(Object.keys(TEXT) as PolicyFile[]).map((name) => ({ name, hash: sha256(text[name]) })), { name: "soldier policy" as const, hash: sha256(earlier) }];
    const seeded = await accept({ home }, { commonDir: await gitCommonDir(repo.dir), worktree: "c:/elsewhere", shown: current.map((file) => ({ ...file, status: "new" as const })), current });
    expect(seeded.ok).toBe(true);
  }
  return { repo, home, ...(await open(repo.dir, home, policy)) };
}
const card = async (use: Promise<unknown>) => {
  const error = await use.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(TrustNeeded);
  return (error as TrustNeeded).answer.trust;
};
const fileHashes = (shown: { rows: Array<{ kind: string; hash?: string }> }) => shown.rows.flatMap((row) => row.kind === "file" ? [row.hash!] : []);
const policyRow = (shown: { rows: Array<{ kind: string; name?: string }> }) => shown.rows.find((row) => row.kind === "file" && row.name === SOLDIER_POLICY);

describe("the soldier policy's trust card at post office start (ARM-9, M2-AC13)", () => {
  it("raises one card for an inline policy beside the folder's files, as new with its source and changes, and starts nothing", async () => {
    const t = await folder(inline(["build", "review", "research", "test"]));
    const shown = await card(t.office.open("scout"));
    expect(shown.rows.map((row) => row.kind === "file" && row.name)).toEqual(["shadow.config.json", "orchestratorDelegate.md", "agent.md", SOLDIER_POLICY]);
    expect(policyRow(shown)).toMatchObject({ kind: "file", name: SOLDIER_POLICY, state: "new", hash: sha256(inline(["build", "review", "research", "test"])), source: "environment" });
    expect(policyRow(shown)).not.toHaveProperty("soldier");
    expect(t.started).toHaveLength(0);
    expect((await card(t.office.open("tank"))).card).toBe(shown.card);
  });

  it("raises the card for the policy alone once the folder's files are accepted, and `Not now` starts none", async () => {
    const t = await folder(inline(["build", "review"]), [inline(["review"])]);
    const first = await card(t.office.open("scout"));
    expect(first.rows.filter((row) => row.kind === "file").map((row) => row.name)).toEqual([SOLDIER_POLICY]);
    // The owner declines: nothing is accepted, so the same card waits and nothing starts.
    const again = await card(t.office.open("scout"));
    expect(again.card).toBe(first.card);
    expect((await readRecord({ home: t.home }, await gitCommonDir(t.repo.dir)))!.accepted[SOLDIER_POLICY]).toEqual([sha256(inline(["review"]))]);
    expect(t.started).toHaveLength(0);
  });

  it("refuses an acceptance that leaves out the policy's hash, or names a card that is no longer current, and accepts nothing", async () => {
    const t = await folder(inline(["build", "review"]), [inline(["review"])]);
    const shown = await card(t.office.open("scout"));
    await expect(t.office.trust(shown.card, [])).rejects.toThrow("not the ones the trust card showed");
    await expect(t.office.trust("not-the-card", fileHashes(shown))).rejects.toThrow("no longer the one waiting");
    expect((await readRecord({ home: t.home }, await gitCommonDir(t.repo.dir)))!.accepted[SOLDIER_POLICY]).toEqual([sha256(inline(["review"]))]);
    await card(t.office.open("scout"));
    expect(t.started).toHaveLength(0);
  });

  it("shows what the policy adds over the default, per soldier, on the policy's row", async () => {
    const config = JSON.stringify({ soldiers: { agy: { cli: "agy", model: "gemini-x", shadowName: "Hunter" } } });
    const delegate = "---\nsoldiers:\n  agy:\n    roles: [review]\n    write: false\n---\nguide\n";
    const policy = JSON.stringify({ version: 1, models: [{ cli: "agy", model: "gemini-x", kinds: ["build", "review", "research", "test"] }] });
    const t = await folder(policy, [], { "shadow.config.json": config, "orchestratorDelegate.md": delegate, "agent.md": "" });
    const shown = await card(t.office.armyTrusted());
    expect(policyRow(shown)).toMatchObject({ state: "new", changes: [{ soldier: "Hunter", cli: "agy", model: "gemini-x", change: "build added" }] });
    expect(t.started).toHaveLength(0);
  });

  it("names a supplied roster's soldier on the policy row by its supplied name, not its key (review 280 C5)", async () => {
    const repo = makeRepo({ "README.md": "x\n", ...TEXT }); repos.push(repo);
    const home = await mkdtemp(join(homedir(), ".sa-test-policy-card-home-")); homes.push(home);
    const policy = JSON.stringify({ version: 1, models: [{ cli: "agy", model: "gemini-x", kinds: ["build", "review", "research", "test"] }] });
    const office = await PostOffice.create({ cwd: repo.dir, credential, trustHome: home, restartDelaysMs: [0, 0, 0], policy: loadPolicy({ SHADOW_POLICY: policy }),
      roster: makeRoster({ scout: { cli: "agy", model: "gemini-x", roles: ["review"], write: false } }), names: new Map([["scout", "Hunter"]]),
      channelFactory: () => { throw new Error("no soldier starts before the card is accepted"); } });
    offices.push(office);
    const shown = await card(office.armyTrusted());
    expect(policyRow(shown)).toMatchObject({ state: "new", changes: [{ soldier: "Hunter", cli: "agy", model: "gemini-x", change: "build added" }] });
  });

  it("starts soldiers once the owner accepts the card, and keeps starting them after", async () => {
    const t = await folder(inline(["build", "review"]));
    const shown = await card(t.office.open("scout"));
    await t.office.trust(shown.card, fileHashes(shown));
    const opened = await t.office.open("scout");
    expect(opened.soldier).toBe("scout");
    await t.office.open("tank");
    expect(t.started).toHaveLength(2);
    const record = await readRecord({ home: t.home }, await gitCommonDir(t.repo.dir));
    expect(record!.accepted[SOLDIER_POLICY]).toEqual([sha256(inline(["build", "review"]))]);
  });

  it("shows a policy file changed after acceptance as `changed` with the new hash, and starts none until it is accepted again", async () => {
    const dir = await mkdtemp(join(homedir(), ".sa-test-policy-card-file-")); homes.push(dir);
    const file = join(dir, "policy.json");
    await writeFile(file, inline(["build", "review"]));
    const t = await folder(file, [inline(["review"])]);
    const shown = await card(t.office.open("scout"));
    expect(shown.rows.filter((row) => row.kind === "file").map((row) => row.name)).toEqual([SOLDIER_POLICY]);
    expect(policyRow(shown)).toMatchObject({ state: "changed", hash: sha256(inline(["build", "review"])), source: file });
    expect((await card(t.office.open("tank"))).card).toBe(shown.card);
    expect(t.started).toHaveLength(0);
    await t.office.trust(shown.card, fileHashes(shown));
    await t.office.open("scout");
    expect(t.started).toHaveLength(1);
  });

  it("raises no card for an inline policy with the same text as an accepted one, and `changed` for a different one", async () => {
    const text = inline(["build", "review"]);
    const same = await folder(text, [text]);
    expect((await same.office.open("scout")).soldier).toBe("scout");
    expect(same.started).toHaveLength(1);
    const other = await folder(inline(["review"]), [text]);
    const changed = await card(other.office.open("scout"));
    expect(policyRow(changed)).toMatchObject({ state: "changed", source: "environment", hash: sha256(inline(["review"])) });
    expect(other.started).toHaveLength(0);
  });
});
