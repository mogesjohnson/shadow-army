import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRoster } from "../core/roster.testutil.js";
import { makeRepo } from "../workspace/testRepo.testutil.js";
import type { ChannelOptions } from "./channel.js";
import { credential, factory } from "./fixture-main.testutil.js";
import { loadPolicy, type PolicyLoad } from "./policy.js";
import { PostOffice, TrustNeeded, soldierEnvironment, type OfficeEvent } from "./postOffice.js";
import { offices, repos, useOfficeHooks } from "./postOffice.testutil.js";

useOfficeHooks();
const homes: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))); });

const roster = makeRoster({
  scout: { cli: "claude", model: "synthetic", roles: ["review"], write: false },
  smith: { cli: "claude", model: "smith-1", roles: ["build", "review"], write: true },
});
const inline = (models: unknown[]) => JSON.stringify({ version: 1, models });

/**
 * An office over the two-soldier roster; `policy` unset reads `SHADOW_POLICY` as the real start does. The owner has accepted
 * the trust card a policy from the environment or a file raises (M2-AC13), in a trust home of the test's own, so these tests
 * reach what they check; the card itself is tested in postOffice.policyCard.test.ts.
 */
async function office(policy?: PolicyLoad) {
  const repo = makeRepo(); repos.push(repo);
  const events: OfficeEvent[] = [];
  const launched: ChannelOptions[] = [];
  const home = await mkdtemp(join(homedir(), ".sa-test-policy-home-")); homes.push(home);
  const made = await PostOffice.create({ cwd: repo.dir, credential, roster, trustHome: home, ...(policy ? { policy } : {}), onEvent: (event) => events.push(event),
    channelFactory: (options) => { launched.push(options); return factory(options); } });
  offices.push(made);
  const shown = await made.armyTrusted().then(() => undefined, (error: unknown) => error);
  if (shown instanceof TrustNeeded) await made.trust(shown.answer.trust.card, shown.answer.trust.rows.flatMap((row) => row.kind === "file" ? [row.hash] : []));
  else if (shown) throw shown;
  const of = (type: string, soldier?: string) => events.filter((event) => event.type === type && (soldier === undefined || event.soldier === soldier));
  const message = (event: OfficeEvent | undefined) => (event?.data as { message?: string } | undefined)?.message;
  return { office: made, events, launched, of, message };
}

describe("the soldier policy at post office start (ARM-9)", () => {
  it("shows the default's source and hash, and each soldier's kinds and read-only file, with SHADOW_POLICY unset (M2-AC12)", async () => {
    vi.stubEnv("SHADOW_POLICY", undefined);
    const t = await office();
    const [line] = t.of("policy");
    expect(line?.data).toMatchObject({ source: "default", hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(t.message(line)).toMatch(/^soldier policy · default · [a-f0-9]{12}$/);
    await t.office.open("scout");
    expect(t.of("soldier_policy", "scout")[0]?.data).toMatchObject({ entry: "claude *", kinds: ["review"], readOnly: true, readOnlyBy: "delegate" });
    expect(t.message(t.of("soldier_policy", "scout")[0])).toBe("scout · claude synthetic · entry claude * · review · no build, no research, no test · read-only (orchestratorDelegate.md)");
  });

  it("reads SHADOW_POLICY once, and an exact blocked entry refuses that soldier, naming it, while another starts (M2-AC13 last bullet)", async () => {
    vi.stubEnv("SHADOW_POLICY", inline([{ cli: "claude", model: "*", kinds: ["build", "review"] }, { cli: "claude", model: "synthetic", blocked: true }]));
    const t = await office();
    vi.stubEnv("SHADOW_POLICY", inline([{ cli: "claude", model: "*", kinds: ["review"] }]));
    expect(t.of("policy")[0]?.data).toMatchObject({ source: "environment" });
    await expect(t.office.open("scout")).rejects.toThrow("scout can't start: soldier policy entry claude synthetic blocks claude synthetic (environment)");
    expect(t.of("refused", "scout")).toHaveLength(1);
    expect(t.of("opened", "scout")).toHaveLength(0);
    await t.office.open("smith");
    // Read at start: the later change to the variable does not take build away.
    expect(t.of("soldier_policy", "smith")[0]?.data).toMatchObject({ kinds: ["build", "review"], readOnly: false });
    expect(t.launched).toHaveLength(1);
  });

  it("refuses a soldier no entry matches, and starts the others (M2-AC14)", async () => {
    vi.stubEnv("SHADOW_POLICY", inline([{ cli: "claude", model: "smith*", kinds: ["review"] }]));
    const t = await office();
    await expect(t.office.open("scout")).rejects.toThrow("scout can't start: no soldier policy entry matches claude synthetic (environment)");
    await t.office.open("smith");
    expect(t.of("opened", "smith")).toHaveLength(1);
  });

  it("keeps a model the policy gives no build read-only, refuses its claims, and names both files (ARM-9 one source per fact)", async () => {
    vi.stubEnv("SHADOW_POLICY", inline([{ cli: "claude", model: "*", kinds: ["review", "research"] }]));
    const t = await office();
    await expect(t.office.open("smith", { claims: ["src/a.ts"] })).rejects.toThrow("smith cannot write: the soldier policy entry claude * (environment) gives it no build");
    expect(t.launched).toHaveLength(0);
    await t.office.open("smith");
    expect(t.of("soldier_policy", "smith")[0]?.data).toMatchObject({ kinds: ["review"], readOnly: true, readOnlyBy: "policy" });
    const notes = t.of("policy_note", "smith").map((event) => t.message(event));
    expect(notes).toEqual(["smith: orchestratorDelegate.md allows build, but the soldier policy entry claude * (environment) doesn't, so the policy holds and it takes no build"]);
  });

  const bad: [string, string | undefined, string][] = [
    ["a relative path", "policy.json", "soldier policy (policy.json): SHADOW_POLICY is not a fully qualified path"],
    ["an empty value", "  ", "soldier policy (environment): SHADOW_POLICY is empty"],
    ["invalid JSON", "{ version: 1", "soldier policy (environment): not valid JSON"],
    ["an unknown kind", inline([{ cli: "claude", model: "*", kinds: ["orchestrate"] }]), `soldier policy (environment): models[0] (claude *) has an unknown kind "orchestrate"`],
    ["a cli that names no adapter", inline([{ cli: "gpt", model: "*", kinds: ["review"] }]), `soldier policy (environment): models[0] names "gpt", which is no adapter`],
    ["a blocked of false", inline([{ cli: "claude", model: "*", blocked: false }]), `soldier policy (environment): models[0] (claude *) has a "blocked" other than true`],
  ];
  it.each(bad)("starts with %s, shows the error with its source, refuses every soldier and never uses the default (M2-AC14)", async (_name, value, error) => {
    vi.stubEnv("SHADOW_POLICY", value);
    const t = await office();
    const line = t.of("policy")[0];
    expect((line?.data as { error: string }).error.startsWith(error)).toBe(true);
    expect(line?.data).not.toHaveProperty("hash");
    for (const key of ["scout", "smith"]) await expect(t.office.open(key)).rejects.toThrow(`${key} can't start: ${error}`);
    expect(t.of("refused")).toHaveLength(2);
    expect(t.launched).toHaveLength(0);
  });

  it("refuses every soldier when the shipped default itself is damaged (M2-AC14)", async () => {
    const t = await office(loadPolicy({}, { defaultText: "{\"version\": 1, \"models\": []}" }));
    expect(t.message(t.of("policy")[0])).toBe(`soldier policy (default): "models" is empty; no soldier starts until it is fixed and the post office starts again`);
    await expect(t.office.open("scout")).rejects.toThrow(`scout can't start: soldier policy (default): "models" is empty`);
    expect(t.launched).toHaveLength(0);
  });

  it("launches each soldier's CLI without SHADOW_POLICY, in any case (M2-AC15's environment part)", async () => {
    vi.stubEnv("SHADOW_POLICY", inline([{ cli: "claude", model: "*", kinds: ["review"] }]));
    const t = await office();
    await t.office.open("scout");
    const env = (t.launched[0] as ChannelOptions & { env?: NodeJS.ProcessEnv }).env;
    expect(env).toBeDefined();
    expect(Object.keys(env!).some((key) => key.toUpperCase() === "SHADOW_POLICY")).toBe(false);
    expect(env!.PATH ?? env!.Path).toBe(process.env.PATH ?? process.env.Path);
    expect(soldierEnvironment({ Shadow_Policy: "x", KEEP: "y" })).toEqual({ KEEP: "y" });
  });
});
