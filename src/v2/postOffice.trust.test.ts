// ARM-7 (M1b-28, #143 C1-C4, C6, C7): the post office's trust gate, with fake channels and a trust home of the test's own.
// Not covered here: a real claude CLI reading the checked `.mcp.json`, the mod's dialog, and macOS.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { ChannelOptions, NativeChannel } from "./channel.js";
import { HarnessGit } from "./git/harness.js";
import { PostOffice, TrustNeeded, type OfficeEvent } from "./postOffice.js";
import type { GitFactory } from "./snapshot.js";
import { credential, until } from "./fixture-main.testutil.js";
import { offices, repos, snapshots, useOfficeHooks } from "./postOffice.testutil.js";
import { accept, gitCommonDir, readRecord, sha256, type PolicyFile } from "./trust.js";

useOfficeHooks();

// Each test makes a real repository and opens (and often sends to) a soldier: a worktree, a snapshot and several git
// processes, measured at about 1 s to create the office, 3 s to open and 5 s to send on a loaded machine. That is real work,
// not a wait, so under load it passes the 5 s default (reviews 235, 239, 244, 247); the budget is stated here once.
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 30_000 }); // Windows keeps vitest.config.ts's 60 s
const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))); });

const DELEGATE = "---\nsoldiers:\n  scout:\n    roles: [review]\n    write: false\n  tank:\n    roles: [build]\n---\nguide\n";
const config = (autonomy = "supervised", tankModel = "m2") => JSON.stringify({ soldiers: { scout: { cli: "claude", model: "m1", autonomy }, tank: { cli: "claude", model: tankModel } } });
const slash = (path: string) => { const out = path.replace(/\\/g, "/"); return process.platform === "linux" ? out : out.toLowerCase(); };

async function folder(files: Record<string, string> = { "shadow.config.json": config("auto"), "orchestratorDelegate.md": DELEGATE, "agent.md": "" }, extra: Partial<Parameters<typeof PostOffice.create>[0]> = {}) {
  const repo = makeRepo({ "README.md": "x\n", ...files }); repos.push(repo);
  const home = await mkdtemp(join(homedir(), ".sa-test-trust-home-")); homes.push(home);
  const started: ChannelOptions[] = [];
  const events: OfficeEvent[] = [];
  const stub = (options: ChannelOptions): NativeChannel => {
    started.push(options);
    return { async send() { return { status: "completed", text: "ok", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} };
  };
  const office = await PostOffice.create({ cwd: repo.dir, credential, channelFactory: stub, trustHome: home, restartDelaysMs: [0, 0, 0], onEvent: (event) => events.push(event), ...extra });
  offices.push(office);
  return { repo, home, office, started, events };
}
const card = async (use: Promise<unknown>) => {
  const error = await use.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(TrustNeeded);
  return (error as TrustNeeded).answer.trust;
};
const fileHashes = (shown: { rows: Array<{ kind: string; hash?: string }> }) => shown.rows.flatMap((row) => row.kind === "file" ? [row.hash!] : []);
const accepted = async (home: string, dir: string) => readRecord({ home }, await gitCommonDir(dir));
const snapshotsMade = () => existsSync(snapshots) ? readdirSync(snapshots).flatMap((sub) => readdirSync(join(snapshots, sub)).filter((name) => name.startsWith("session-"))) : [];

describe("the trust gate (ARM-7)", () => {
  it("starts with untrusted files, even invalid ones, and answers the first use with the card, starting nothing (C1)", async () => {
    const t = await folder({ "shadow.config.json": "{ not json", "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const before = snapshotsMade().length;
    const shown = await card(t.office.open("scout"));
    expect(shown.rows.map((row) => row.kind === "file" && [row.name, row.state])).toEqual([["shadow.config.json", "new"], ["orchestratorDelegate.md", "new"], ["agent.md", "new"]]);
    expect(t.started).toHaveLength(0);
    expect(snapshotsMade().length).toBe(before);
    expect(t.events.some((event) => event.type === "trust_card")).toBe(true);
  });

  it("parses the roster from the accepted bytes, and shows the soldiers set above supervised", async () => {
    const t = await folder();
    const shown = await card(t.office.armyTrusted());
    expect(shown.rows).toContainEqual({ kind: "soldier", name: "scout", cli: "claude", model: "m1", autonomy: "auto" });
    await t.office.trust(shown.card, fileHashes(shown));
    const opened = await t.office.open("scout");
    expect(t.started[0]!.autonomy).toBe("auto");
    expect(opened.soldier).toBe("scout");
    const record = await accepted(t.home, t.repo.dir);
    expect(record!.accepted["shadow.config.json"]).toEqual([sha256(config("auto"))]);
  });

  it("refuses a stale card and hashes not shown, and gives two uses of one content one card (C4)", async () => {
    const t = await folder();
    const first = await card(t.office.open("scout"));
    const again = await card(t.office.open("tank"));
    expect(again.card).toBe(first.card);
    await expect(t.office.trust(first.card, [...fileHashes(first)].reverse())).rejects.toThrow("not the ones the trust card showed");
    await writeFile(join(t.repo.dir, "shadow.config.json"), config("full"));
    const second = await card(t.office.open("scout"));
    expect(second.card).not.toBe(first.card);
    await expect(t.office.trust(first.card, fileHashes(first))).rejects.toThrow("no longer the one waiting");
    expect(await accepted(t.home, t.repo.dir)).toBeNull();
    await t.office.trust(second.card, fileHashes(second));
    await t.office.open("scout");
    expect(t.started[0]!.autonomy).toBe("full");
  });

  it("records a working tree's own list when its files were accepted elsewhere, so a removed one shows as gone (C7)", async () => {
    const t = await folder();
    const commonDir = await gitCommonDir(t.repo.dir);
    const current = (["shadow.config.json", "orchestratorDelegate.md", "agent.md"] as PolicyFile[]).map((name) => ({ name, hash: sha256(name === "shadow.config.json" ? config("auto") : name === "agent.md" ? "" : DELEGATE) }));
    const seeded = await accept({ home: t.home }, { commonDir, worktree: "c:/elsewhere", shown: current.map((file) => ({ ...file, status: "new" as const })), current });
    expect(seeded.ok).toBe(true);
    await t.office.open("scout");
    expect((await accepted(t.home, t.repo.dir))!.worktrees[slash(t.repo.dir)]).toEqual(Object.fromEntries(current.map((file) => [file.name, file.hash])));
    await t.office.closeSession("scout");
    await unlink(join(t.repo.dir, "orchestratorDelegate.md"));
    const shown = await card(t.office.open("scout"));
    expect(shown.rows).toContainEqual({ kind: "file", name: "orchestratorDelegate.md", state: "gone", hash: current[1]!.hash });
  });

  it("checks a snapshot's own .mcp.json before making it, and makes none while its card waits (C2)", async () => {
    const committed = JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } });
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": committed });
    // The folder's own copy differs from HEAD's, which is the one a snapshot of HEAD would hold.
    await writeFile(join(t.repo.dir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    const folderCard = await card(t.office.open("scout"));
    await t.office.trust(folderCard.card, fileHashes(folderCard));
    const before = snapshotsMade().length;
    const shown = await card(t.office.open("scout"));
    expect(shown.rows).toEqual([
      { kind: "file", name: ".mcp.json", state: "changed", hash: sha256(committed), soldier: "scout" },
      { kind: "server", file: ".mcp.json", name: "tool", target: "node server.js" },
    ]);
    expect(snapshotsMade().length).toBe(before);
    expect(t.started).toHaveLength(0);
    await t.office.trust(shown.card, fileHashes(shown));
    const opened = await t.office.open("scout");
    expect(await readFile(join(opened.cwd, ".mcp.json"), "utf8")).toBe(committed);
  });

  it("checks a checkout's own committed .claude/settings.json before making it, as its .mcp.json (review 294 C1)", async () => {
    const committed = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node hook.js" }] }] } });
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".claude/settings.json": committed });
    await writeFile(join(t.repo.dir, ".claude", "settings.json"), "{}");
    const folderCard = await card(t.office.open("tank", { claims: ["src/**"] }));
    await t.office.trust(folderCard.card, fileHashes(folderCard));
    const before = snapshotsMade().length;
    // A writer's worktree is checked at its base commit too, and none is made while the card waits.
    expect((await card(t.office.open("tank", { claims: ["src/**"] }))).rows).toEqual([{ kind: "file", name: ".claude/settings.json", state: "changed", hash: sha256(committed), soldier: "tank" }]);
    const shown = await card(t.office.open("scout"));
    expect(shown.rows).toEqual([{ kind: "file", name: ".claude/settings.json", state: "changed", hash: sha256(committed), soldier: "scout" }]);
    expect(snapshotsMade().length).toBe(before);
    expect(t.started).toHaveLength(0);
    await t.office.trust(shown.card, fileHashes(shown));
    const opened = await t.office.open("scout");
    expect(await readFile(join(opened.cwd, ".claude", "settings.json"), "utf8")).toBe(committed);
  });

  it("gates only a claude soldier on its checkout's .claude/settings.json, never a codex one (review 302 C3)", async () => {
    const committed = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node hook.js" }] }] } });
    const delegate = "---\nsoldiers:\n  scout:\n    roles: [review]\n    write: false\n  cody:\n    roles: [review]\n    write: false\n---\nguide\n";
    const soldiers = JSON.stringify({ soldiers: { scout: { cli: "claude", model: "m1" }, cody: { cli: "codex", model: "gpt-test" } } });
    const codex: NativeChannel[] = [];
    const t = await folder({ "shadow.config.json": soldiers, "orchestratorDelegate.md": delegate, "agent.md": "", ".claude/settings.json": committed }, {
      codexFactory: () => { const one: NativeChannel = { async send() { return { status: "completed", text: "ok", refusal: false }; }, async interrupt() {}, async respondApproval() {}, async close() {} }; codex.push(one); return one; },
    });
    await writeFile(join(t.repo.dir, ".claude", "settings.json"), "{}");
    const folderCard = await card(t.office.open("cody"));
    await t.office.trust(folderCard.card, fileHashes(folderCard));
    // Codex never loads the file, so its snapshot of the commit starts with no card.
    const opened = await t.office.open("cody");
    expect(await readFile(join(opened.cwd, ".claude", "settings.json"), "utf8")).toBe(committed);
    expect((await card(t.office.open("scout"))).rows).toEqual([{ kind: "file", name: ".claude/settings.json", state: "changed", hash: sha256(committed), soldier: "scout" }]);
  });

  it("shows a checkout's untrusted .mcp.json and .claude/settings.json on one card (review 294 C1)", async () => {
    const mcp = JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } });
    const settings = JSON.stringify({ statusLine: { type: "command", command: "node line.js" } });
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": mcp, ".claude/settings.json": settings });
    await writeFile(join(t.repo.dir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    await writeFile(join(t.repo.dir, ".claude", "settings.json"), "{}");
    const folderCard = await card(t.office.open("scout"));
    await t.office.trust(folderCard.card, fileHashes(folderCard));
    const shown = await card(t.office.open("scout"));
    expect(shown.rows).toEqual([
      { kind: "file", name: ".mcp.json", state: "changed", hash: sha256(mcp), soldier: "scout" },
      { kind: "file", name: ".claude/settings.json", state: "changed", hash: sha256(settings), soldier: "scout" },
      { kind: "server", file: ".mcp.json", name: "tool", target: "node server.js" },
    ]);
    await t.office.trust(shown.card, fileHashes(shown));
    expect(await readFile(join((await t.office.open("scout")).cwd, ".claude", "settings.json"), "utf8")).toBe(settings);
  });

  it("reads the checkout's .mcp.json by the commit's own attributes, not the folder's uncommitted ones (F4)", async () => {
    const committed = `${JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } }, null, 2)}\n`;
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": committed, ".gitattributes": ".mcp.json text eol=crlf\n" });
    // The commit's own attributes make a checkout write CRLF; the folder's uncommitted ones would leave the bytes as committed.
    await writeFile(join(t.repo.dir, ".gitattributes"), ".mcp.json -text\n");
    await writeFile(join(t.repo.dir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    const folderCard = await card(t.office.open("scout"));
    await t.office.trust(folderCard.card, fileHashes(folderCard));
    const shown = await card(t.office.open("scout"));
    expect(shown.rows[0]).toEqual({ kind: "file", name: ".mcp.json", state: "changed", hash: sha256(committed.replace(/\n/g, "\r\n")), soldier: "scout" });
  });

  it("names the git version needed when git has no --attr-source, starting nothing (review 241 C3)", async () => {
    const committed = JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } });
    // Git before 2.41 refuses the option with its usage text; every other command is the real harness git.
    const gitFactory: GitFactory = (repo) => {
      const harness = new HarnessGit({ repo, hooksDir: join(repo.workTree, ".shadow", "v2", "hooks") });
      return { run: async (args, kind, cwd) => args[0]!.startsWith("--attr-source")
        ? { code: 129, stdout: "", stderr: `unknown option: ${args[0]}\nusage: git [-v | --version] [-h | --help] [-C <path>] <command> [<args>]\n` }
        : harness.run(args, kind, cwd) };
    };
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": committed }, { gitFactory });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    const before = snapshotsMade().length;
    const error = await t.office.open("scout").then(() => undefined, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("git is older than 2.41");
    expect(error!.message).toContain("nothing was started");
    expect(error!.message).not.toContain("usage:");
    expect(snapshotsMade().length).toBe(before);
    expect(t.started).toHaveLength(0);
  });

  it("keeps git's own error when reading the checkout's .mcp.json fails for another reason (review 241 C3)", async () => {
    const committed = JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } });
    const gitFactory: GitFactory = (repo) => {
      const harness = new HarnessGit({ repo, hooksDir: join(repo.workTree, ".shadow", "v2", "hooks") });
      return { run: async (args, kind, cwd) => args[0]!.startsWith("--attr-source")
        ? { code: 128, stdout: "", stderr: "fatal: bad --attr-source or GIT_ATTR_SOURCE" }
        : harness.run(args, kind, cwd) };
    };
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": committed }, { gitFactory });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    const error = await t.office.open("scout").then(() => undefined, (e: unknown) => e as Error);
    expect(error!.message).toContain("fatal: bad --attr-source or GIT_ATTR_SOURCE");
    expect(error!.message).not.toContain("older than");
    expect(t.started).toHaveLength(0);
  });

  it("gives two soldiers that meet the same checkout .mcp.json one card with one identity (review 230 C3)", async () => {
    const committed = JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } });
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": committed });
    await writeFile(join(t.repo.dir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    const folderCard = await card(t.office.open("scout"));
    await t.office.trust(folderCard.card, fileHashes(folderCard));
    const [scout, tank] = await Promise.all([card(t.office.open("scout")), card(t.office.open("tank"))]);
    expect(tank.card).toBe(scout.card);
    expect(scout.rows[0]).toMatchObject({ name: ".mcp.json", soldier: "scout" });
    expect(tank.rows[0]).toMatchObject({ name: ".mcp.json", soldier: "tank" });
    // Review 231 C1: the folder's card, then the shared card once for the first soldier and again, same identity, when the second joins.
    const cards = t.events.filter((event) => event.type === "trust_card").map((event) => event.data as { card: string; soldiers?: string[]; rows: Array<{ kind: string; soldier?: string }> });
    expect(cards).toHaveLength(3);
    expect(cards.slice(1).map((one) => one.card)).toEqual([scout.card, scout.card]);
    // The two opens run at once, so either soldier may reach the gate first.
    expect(["scout", "tank"]).toContain(cards[1]!.soldiers!.join());
    expect([...cards[2]!.soldiers!].sort()).toEqual(["scout", "tank"]);
    expect(cards[2]!.rows.filter((row) => row.kind === "file").map((row) => row.soldier).sort()).toEqual(["scout", "tank"]);
    // A soldier that meets the card again joins nothing and sends nothing more.
    await card(t.office.open("tank"));
    expect(t.events.filter((event) => event.type === "trust_card")).toHaveLength(3);
    await t.office.trust(scout.card, fileHashes(scout));
    expect((await t.office.open("tank")).soldier).toBe("tank");
  });

  it("keeps a restart that meets the card waiting, and gives the owner's next use that card, not the old channel (C3, C6)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("scout");
    expect(t.started).toHaveLength(1);
    await writeFile(join(t.repo.dir, "shadow.config.json"), config("auto"));
    t.started[0]!.onEvent({ type: "closed", data: {} });
    await until(() => t.events.some((event) => event.type === "trust_wait"));
    expect(t.started).toHaveLength(1);
    const shown = await card(t.office.send("scout", "hello"));
    expect(shown.rows).toContainEqual({ kind: "file", name: "shadow.config.json", state: "changed", hash: sha256(config("auto")) });
    expect(t.started).toHaveLength(1);
    await t.office.trust(shown.card, fileHashes(shown));
    await until(() => t.started.length === 2);
    expect(t.started[1]!.autonomy).toBe("auto");
    expect((await t.office.send("scout", "hello")).status).toBe("completed");
  });

  it("takes a restarted writer down, releasing its write state, when the accepted roster revokes its build role (C3)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("tank"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("tank", { claims: ["src/**"] });
    await writeFile(join(t.repo.dir, "orchestratorDelegate.md"), DELEGATE.replace("roles: [build]", "roles: [review]"));
    t.started[0]!.onEvent({ type: "closed", data: {} });
    await until(() => t.events.some((event) => event.type === "trust_wait"));
    const shown = await card(t.office.send("tank", "hello", { claims: ["src/**"] }));
    await t.office.trust(shown.card, fileHashes(shown));
    await until(() => t.events.some((event) => event.type === "down"));
    expect(String((t.events.find((event) => event.type === "down")!.data as { reason: string }).reason)).toContain("cannot write any more");
    expect(t.started).toHaveLength(1);
  });

  it("reads the common git directory again after a failed read, instead of caching the failure", async () => {
    const t = await folder();
    const git = (t.office as unknown as { officeGit: { run: (...args: unknown[]) => Promise<unknown> } }).officeGit;
    const run = git.run;
    git.run = async () => { git.run = run; throw new Error("held"); };
    await expect(t.office.armyTrusted()).rejects.toThrow("held");
    await card(t.office.armyTrusted());
  });

  it("restarts from the roster its own gate accepted, though another gate replaced the shared one meanwhile (F2)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("scout");
    const inner = t.office as unknown as { trusted: () => Promise<unknown>; roster: unknown };
    const gate = inner.trusted.bind(t.office);
    // Another open's gate, run while this restart awaits, leaves a roster without scout in the shared field.
    inner.trusted = async () => { const policy = await gate(); inner.roster = { monarch: { default: "" }, soldiers: new Map(), guide: "", rules: { all: "", perSoldier: new Map() } }; return policy; };
    t.started[0]!.onEvent({ type: "closed", data: {} });
    await until(() => t.started.length === 2 || t.events.some((event) => event.type === "down"));
    expect(t.events.filter((event) => event.type === "down")).toEqual([]);
    expect(t.started).toHaveLength(2);
  });

  it("frees a restarted writer's claims when its restart fails after the gate (F3)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("tank"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("tank", { claims: ["src/**"] });
    const inner = t.office as unknown as { renewLease: () => Promise<boolean>; sessions: Map<string, { write?: { ws: { release(): Promise<void> } } }> };
    const ws = inner.sessions.get("tank")!.write!.ws, release = ws.release.bind(ws);
    let released = 0;
    ws.release = async () => { released++; await release(); };
    inner.renewLease = async () => false;
    t.started[0]!.onEvent({ type: "closed", data: {} });
    await until(() => t.events.some((event) => event.type === "down"));
    expect(String((t.events.find((event) => event.type === "down")!.data as { reason: string }).reason)).toContain("lease was lost");
    await until(() => released > 0);
    expect(t.started).toHaveLength(1);
  });

  it("retries a restart whose gate met the card while the owner accepted it (F5)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("scout");
    const inner = t.office as unknown as { trusted: () => Promise<unknown> };
    const gate = inner.trusted.bind(t.office);
    let reached!: () => void, release!: () => void;
    const met = new Promise<void>((done) => { reached = done; }), held = new Promise<void>((done) => { release = done; });
    // The restart's gate meets the card, then the owner's acceptance lands before the restart records its wait.
    inner.trusted = async () => { try { return await gate(); } catch (error) { inner.trusted = gate; reached(); await held; throw error; } };
    await writeFile(join(t.repo.dir, "shadow.config.json"), config("auto"));
    t.started[0]!.onEvent({ type: "closed", data: {} });
    await met;
    const shown = t.events.filter((event) => event.type === "trust_card").at(-1)!.data as { card: string; rows: Array<{ kind: string; hash?: string }> };
    await t.office.trust(shown.card, fileHashes(shown));
    release();
    await until(() => t.started.length === 2);
    expect(t.started[1]!.autonomy).toBe("auto");
  });

  it("holds a restart whose trust store can't be read for the owner's next use, which tries again, instead of taking it down (F6)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("scout");
    const inner = t.office as unknown as { trusted: () => Promise<unknown> };
    const gate = inner.trusted.bind(t.office);
    inner.trusted = async () => { inner.trusted = gate; throw new Error("the trust store is busy"); };
    t.started[0]!.onEvent({ type: "closed", data: {} });
    await until(() => t.events.some((event) => event.type === "trust_wait" || event.type === "down"));
    expect(t.events.filter((event) => event.type === "down")).toEqual([]);
    expect(JSON.stringify(t.events.find((event) => event.type === "trust_wait")!.data)).toContain("the trust store is busy; the next use tries again");
    expect(t.started).toHaveLength(1);
    expect((await t.office.send("scout", "hello")).status).toBe("completed");
    expect(t.started).toHaveLength(2);
  });

  it("refuses a card once its gate passes, so a file put back can't be accepted from it (F7)", async () => {
    const t = await folder({ "shadow.config.json": config(), "orchestratorDelegate.md": DELEGATE, "agent.md": "" });
    const first = await card(t.office.open("scout"));
    await t.office.trust(first.card, fileHashes(first));
    await t.office.open("scout");
    await t.office.closeSession("scout");
    await writeFile(join(t.repo.dir, "shadow.config.json"), config("full"));
    const stale = await card(t.office.open("scout"));
    await writeFile(join(t.repo.dir, "shadow.config.json"), config());
    await t.office.open("scout");
    await expect(t.office.trust(stale.card, fileHashes(stale))).rejects.toThrow("no longer the one waiting");
    expect((await accepted(t.home, t.repo.dir))!.accepted["shadow.config.json"]).toEqual([sha256(config())]);
  });

  it("lists at most 20 soldiers and 20 servers on a card, the last saying how many more, with secrets redacted (F10)", async () => {
    const servers: Record<string, unknown> = {};
    for (let at = 0; at < 29; at++) servers[`tool${at}`] = { command: "node", args: [`s${at}.js`] };
    servers.remote = { url: "https://bot:hunter2secret@example.com/mcp" };
    // The last soldier is the one set to full: it is listed first, so the cap never hides it.
    const soldiers = Object.fromEntries(Array.from({ length: 25 }, (_, at) => [`s${at}`, { cli: "claude", model: "m", autonomy: at === 24 ? "full" : "auto" }]));
    const t = await folder({ "shadow.config.json": JSON.stringify({ soldiers }), "orchestratorDelegate.md": DELEGATE, "agent.md": "", ".mcp.json": JSON.stringify({ mcpServers: servers }) });
    const shown = await card(t.office.open("scout"));
    const of = (kind: string) => shown.rows.filter((row) => row.kind === kind) as Array<{ name: string; target?: string }>;
    expect(of("soldier")).toHaveLength(20);
    expect(of("soldier").at(-1)!.name).toBe("+6 more");
    expect(of("soldier")[0]!.name).toBe("s24");
    expect(of("server")).toHaveLength(20);
    expect(of("server").at(-1)!.name).toBe("+11 more");
    expect([of("server")[0]!.name, of("server")[0]!.target]).toEqual(["remote", expect.stringContaining("example.com/mcp")]);
    expect(JSON.stringify(shown.rows)).not.toContain("hunter2secret");
    // The hashes still cover every server: accepting the capped card trusts the whole file.
    await t.office.trust(shown.card, fileHashes(shown));
    expect((await accepted(t.home, t.repo.dir))!.accepted[".mcp.json"]).toEqual([sha256(JSON.stringify({ mcpServers: servers }))]);
  });
});
