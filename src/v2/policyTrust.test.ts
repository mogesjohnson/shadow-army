import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_POLICY_TEXT, loadPolicy, parsePolicy, type Policy, type PolicyLoad } from "./policy.js";
import { policyChanges, policyTrust, type PolicySoldier } from "./policyTrust.js";
import { accept, readRecord, untrustedFiles, type StoreInspector, type TrustDeps, type TrustRecord } from "./trust.js";
import { isTrustRow, policyRowLines, SOLDIER_POLICY, trustHashes } from "./trustRows.js";

const ADAPTERS = new Set(["claude", "codex", "grok", "agy"]);
const PATH = process.platform === "win32" ? "C:\\owner\\policy.json" : "/home/me/policy.json";
const DEFAULT = (parsePolicy(DEFAULT_POLICY_TEXT, "default", ADAPTERS) as Extract<PolicyLoad, { ok: true }>).policy;
const TUSK: PolicySoldier = { key: "Tusk", cli: "agy", model: "gemini-x" };
const OWNER = JSON.stringify({ version: 1, models: [
  { cli: "claude", model: "*", kinds: ["build", "review", "research", "test"] },
  { cli: "codex", model: "*", kinds: ["review", "research", "test"] },
  { cli: "agy", model: "gemini-x", kinds: ["build", "review", "research", "test"] },
  { cli: "agy", model: "*", kinds: ["review", "research", "test"] },
] });
const OTHER = OWNER.replace(`"codex","model":"*","kinds":["review",`, `"codex","model":"*","kinds":["build","review",`);
const fromFile = (text: string) => loadPolicy({ SHADOW_POLICY: PATH }, { readFile: () => text, adapters: ADAPTERS });
const inline = (text: string) => loadPolicy({ SHADOW_POLICY: text }, { adapters: ADAPTERS });
const record = (hashes: string[]): TrustRecord => ({ version: 1, commonDir: "/r/.git", accepted: hashes.length ? { [SOLDIER_POLICY]: hashes } : {}, worktrees: {} });
const card = (rec: TrustRecord | null, load: PolicyLoad, soldiers: PolicySoldier[] = [TUSK]) => policyTrust(rec, "/r", load, soldiers, DEFAULT);

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const clean: StoreInspector = (paths) => paths.map(() => ({ owner: "owner", writableByOthers: false }));
async function deps(): Promise<TrustDeps> {
  const home = await mkdtemp(join(tmpdir(), "shadow-v2-policy-trust-"));
  dirs.push(home);
  return { home, log: () => undefined, ...(process.platform === "win32" ? { inspect: clean } : {}) };
}

describe("the soldier policy as a trust item (ARM-9, M2-AC13)", () => {
  it("shows a new owner policy file with its source, new, its hash and what it adds over the default", () => {
    const load = fromFile(OWNER);
    const trust = card(null, load);
    expect(trust.current).toEqual([{ name: SOLDIER_POLICY, hash: load.ok && load.hash }]);
    expect(trust.untrusted).toEqual([{ name: SOLDIER_POLICY, status: "new", hash: load.ok && load.hash }]);
    expect(trust.rows).toHaveLength(1);
    expect(trust.rows.every(isTrustRow)).toBe(true);
    expect(trustHashes(trust.rows)).toEqual([load.ok && load.hash]);
    expect(policyRowLines(trust.rows[0] as never, (text) => text)).toEqual([`soldier policy · ${PATH} · new · ${(load.ok && load.hash || "").slice(0, 12)} · Tusk · agy · gemini-x · build added`]);
  });

  it("raises no card for the default policy, or for a policy that failed to load", () => {
    expect(card(null, loadPolicy({}, { adapters: ADAPTERS }))).toEqual({ current: [], untrusted: [], rows: [] });
    expect(card(null, inline("{ nope"))).toEqual({ current: [], untrusted: [], rows: [] });
    expect(card(null, loadPolicy({ SHADOW_POLICY: "policy.json" }, { adapters: ADAPTERS }))).toEqual({ current: [], untrusted: [], rows: [] });
  });

  it("trusts the same JSON inline once the file's hash is accepted, and shows a different inline policy as changed", () => {
    const file = fromFile(OWNER);
    const accepted = record([file.ok ? file.hash : ""]);
    expect(card(accepted, inline(OWNER)).rows).toEqual([]);
    expect(card(accepted, inline(OWNER)).current).toHaveLength(1);
    const other = card(accepted, inline(OTHER));
    expect(other.rows).toMatchObject([{ kind: "file", name: SOLDIER_POLICY, state: "changed", source: "environment" }]);
  });

  it("shows a never-accepted inline policy as new, as ARM-9 does for any source", () => {
    expect(card(null, inline(OWNER)).rows).toMatchObject([{ state: "new", source: "environment" }]);
  });

  it("shows the policy file changed after acceptance with its new hash", () => {
    const before = fromFile(OWNER);
    const after = fromFile(OTHER);
    const trust = card(record([before.ok ? before.hash : ""]), after, [{ key: "Igris", cli: "codex" }]);
    expect(trust.rows).toMatchObject([{ state: "changed", hash: after.ok && after.hash }]);
    expect(trust.rows[0]).not.toHaveProperty("changes");
    expect(policyRowLines(trust.rows[0] as never, (text) => text)).toEqual([`soldier policy · ${PATH} · changed · ${(after.ok && after.hash || "").slice(0, 12)}`]);
  });

  it("never makes the policy gone when the variable is unset", () => {
    const load = fromFile(OWNER);
    const rec: TrustRecord = { ...record([load.ok ? load.hash : ""]), worktrees: { "/r": { [SOLDIER_POLICY]: load.ok ? load.hash : "" } } };
    expect(untrustedFiles(rec, "/r", [])).toEqual([]);
    expect(card(rec, loadPolicy({}, { adapters: ADAPTERS }))).toEqual({ current: [], untrusted: [], rows: [] });
  });

  it("leaves a folder file's gone entry to the folder's rows, and keeps an accepted policy trusted", () => {
    const load = fromFile(OWNER);
    const hash = load.ok ? load.hash : "";
    const rec: TrustRecord = { ...record([hash]), worktrees: { "/r": { "shadow.config.json": "b".repeat(64) } } };
    expect(card(rec, load)).toEqual({ current: [{ name: SOLDIER_POLICY, hash }], untrusted: [], rows: [] });
    const fresh = card({ ...rec, accepted: {} }, load);
    expect(fresh.untrusted).toEqual([{ name: SOLDIER_POLICY, status: "new", hash }]);
    expect(fresh.rows).toMatchObject([{ state: "new" }]);
  });

  it("is recorded by the trust store under its one name, for file and inline alike", async () => {
    const d = await deps();
    const trust = card(null, fromFile(OWNER));
    expect((await accept(d, { commonDir: "/r/.git", worktree: "/r", shown: trust.untrusted, current: trust.current })).ok).toBe(true);
    const rec = await readRecord(d, "/r/.git");
    expect(rec?.accepted[SOLDIER_POLICY]).toEqual([trust.current[0].hash]);
    expect(card(rec, inline(OWNER)).rows).toEqual([]);
  });
});

describe("what a policy adds over the default", () => {
  const policy = (models: unknown[]): Policy => (parsePolicy(JSON.stringify({ version: 1, models }), "environment", ADAPTERS) as Extract<PolicyLoad, { ok: true }>).policy;
  const all = ["build", "review", "research", "test"];

  it("names kinds added and removed per soldier, and leaves out soldiers that did not change", () => {
    const owner = policy([
      { cli: "grok", model: "*", kinds: all }, { cli: "codex", model: "*", kinds: ["research"] },
      { cli: "claude", model: "*", kinds: all }, { cli: "agy", model: "*", kinds: ["review", "research", "test"] },
    ]);
    expect(policyChanges(owner, [
      { key: "Beru", cli: "grok", model: "grok-4" }, { key: "Igris", cli: "codex" }, { key: "Kaisel", cli: "claude", model: "opus" }, TUSK,
    ], DEFAULT)).toEqual([
      { soldier: "Beru", cli: "grok", model: "grok-4", change: "review added" },
      { soldier: "Igris", cli: "codex", model: "(no model)", change: "build, review, test removed" },
    ]);
  });

  it("says blocked or no entry where the policy refuses a soldier the default starts", () => {
    const owner = policy([{ cli: "agy", model: "gemini-x", blocked: true }, { cli: "claude", model: "opus", kinds: all }]);
    expect(policyChanges(owner, [TUSK, { key: "Kaisel", cli: "claude", model: "sonnet" }], DEFAULT).map((one) => one.change)).toEqual(["blocked", "no entry"]);
  });
});
