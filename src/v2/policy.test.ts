import { describe, expect, it } from "vitest";
import { allAdapters } from "../adapters/registry.js";
import { DEFAULT_POLICY_TEXT, loadPolicy, matchSoldier, parsePolicy, resolveSoldier, type DelegateEntry, type Policy } from "./policy.js";

const ALL = ["build", "review", "research", "test"];
const file = (models: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ version: 1, models, ...extra });
const ok = (text: string): Policy => {
  const load = parsePolicy(text, "environment");
  if (!load.ok) throw new Error(load.error);
  return load.policy;
};
const SOLE = "/home/me/policy.json";
const POSIX = { platform: "linux" } as const;
const WIN = { platform: "win32" } as const;
const resolve = (policy: Policy, soldier: { key: string; cli: string; model?: string }, delegate: DelegateEntry, source = SOLE) => resolveSoldier(policy, soldier, delegate, source);
const PADDED = `  ${DEFAULT_POLICY_TEXT}`;

describe("M2-AC12: the shipped default", () => {
  it("is used with SHADOW_POLICY unset, names its source and keeps v1's hard rules", () => {
    const load = loadPolicy({});
    expect(load.ok && load.source).toBe("default");
    const policy = ok(DEFAULT_POLICY_TEXT);
    const kinds = (cli: string, model?: string) => { const m = matchSoldier(policy, cli, model); return m.ok ? m.kinds : m; };
    expect(kinds("agy", "gemini-3.1-pro-high")).toEqual(["review", "research", "test"]);
    expect(kinds("grok", "grok-4.7")).toEqual(["build", "research", "test"]);
    expect(kinds("claude", "opus")).toEqual(ALL);
    expect(kinds("codex")).toEqual(ALL);
  });

  it("matches a brand-new agy model to agy's * entry, read-only", () => {
    const resolved = resolve(ok(DEFAULT_POLICY_TEXT), { key: "agy", cli: "agy", model: "gemini-9-new" }, { roles: ["research", "test"], write: false });
    expect(resolved).toMatchObject({ ok: true, kinds: ["research", "test"], readOnly: true, readOnlyBy: "policy", notes: [] });
  });

  it("agrees with the adapters' capabilities", () => {
    const policy = ok(DEFAULT_POLICY_TEXT);
    for (const adapter of allAdapters()) {
      const match = matchSoldier(policy, adapter.id, "any");
      if (!match.ok) throw new Error(match.reason);
      expect(match.kinds.includes("build")).toBe(adapter.capabilities.write);
      // ARM-9's default lets agy review; v1's agy roles (research, test) narrow it, as the last test shows.
      if (adapter.id !== "agy") expect(match.kinds.includes("review")).toBe(adapter.capabilities.review);
    }
  });

});

describe("source", () => {
  it("reads an absolute path and reports it as the source", () => {
    const load = loadPolicy({ SHADOW_POLICY: SOLE }, { ...POSIX, readFile: (path) => (path === SOLE ? DEFAULT_POLICY_TEXT : "") });
    expect(load).toMatchObject({ ok: true, source: SOLE });
  });

  it("hashes the text read, so the same policy from a file or inline has the same hash", () => {
    const inline = loadPolicy({ SHADOW_POLICY: PADDED });
    expect(inline).toMatchObject({ ok: true, source: "environment" });
    const path = loadPolicy({ SHADOW_POLICY: SOLE }, { ...POSIX, readFile: () => PADDED });
    expect(inline.ok && path.ok && inline.hash).toBe(path.ok && path.hash);
    expect(inline.ok && inline.hash).toMatch(/^[0-9a-f]{64}$/);
  });

});

describe("M2-AC14: every bad policy fails closed with its source in the message", () => {
  const agy = { cli: "agy", model: "*", kinds: ["research"] };
  const cases: Array<[string, () => ReturnType<typeof loadPolicy>, string]> = [
    ["an unreadable path", () => loadPolicy({ SHADOW_POLICY: SOLE }, { ...POSIX, readFile: () => { throw new Error("ENOENT"); } }), "cannot be read"],
    ["a relative path", () => loadPolicy({ SHADOW_POLICY: "policy.json" }, { ...POSIX, readFile: () => DEFAULT_POLICY_TEXT }), "fully qualified"],
    ["a Windows drive-root-relative path", () => loadPolicy({ SHADOW_POLICY: "\\policy.json" }, { ...WIN, readFile: () => DEFAULT_POLICY_TEXT }), "fully qualified"],
    ["an empty value", () => loadPolicy({ SHADOW_POLICY: "" }), "empty"],
    ["a value of only spaces", () => loadPolicy({ SHADOW_POLICY: "   " }), "empty"],
    ["invalid JSON", () => loadPolicy({ SHADOW_POLICY: "{not json" }), "not valid JSON"],
    ["a top-level array", () => parsePolicy("[]", "environment"), "JSON object"],
    ["a version other than 1", () => parsePolicy(file([agy], { version: 2 }), "environment"), "must be 1"],
    ["an unknown top-level field", () => parsePolicy(file([agy], { extra: 1 }), "environment"), "unknown field"],
    ["an unknown entry field", () => parsePolicy(file([{ ...agy, note: "x" }]), "environment"), "unknown field"],
    ["an unknown kind", () => parsePolicy(file([{ ...agy, kinds: ["deploy"] }]), "environment"), "unknown kind"],
    ["a cli that names no adapter", () => parsePolicy(file([{ ...agy, cli: "gemini" }]), "environment"), "no adapter"],
    ["a model with * before its end", () => parsePolicy(file([{ ...agy, model: "ge*mini" }]), "environment"), "before its end"],
    ["a model of two stars", () => parsePolicy(file([{ ...agy, model: "a**" }]), "environment"), "before its end"],
    ["a model with a leading star", () => parsePolicy(file([{ ...agy, model: "*a" }]), "environment"), "before its end"],
    ["an empty model", () => parsePolicy(file([{ ...agy, model: "" }]), "environment"), "no \"model\""],
    ["a blocked of false", () => parsePolicy(file([{ cli: "agy", model: "*", blocked: false }]), "environment"), "other than true"],
    ["a missing models", () => parsePolicy(JSON.stringify({ version: 1 }), "environment"), "is missing"],
    ["an empty models", () => parsePolicy(file([]), "environment"), "is empty"],
    ["an empty kinds", () => parsePolicy(file([{ ...agy, kinds: [] }]), "environment"), "empty \"kinds\""],
    ["both kinds and blocked", () => parsePolicy(file([{ ...agy, blocked: true }]), "environment"), "exactly one"],
    ["neither kinds nor blocked", () => parsePolicy(file([{ cli: "agy", model: "*" }]), "environment"), "exactly one"],
    ["a duplicate entry", () => parsePolicy(file([agy, agy]), "environment"), "duplicates"],
    ["a damaged default", () => loadPolicy({}, { defaultText: file([]) }), "is empty"],
  ];
  it.each(cases)("%s", (_name, run, fragment) => {
    const load = run();
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(load.error).toContain(`(${load.source})`);
    expect(load.error).toContain(fragment);
    expect(load.source).not.toBe("");
  });

  it.each([
    ["a drive-root-relative path", "\\policy.json", "win32"],
    ["a POSIX-style rooted path, which has no drive", SOLE, "win32"],
    ["a drive-relative path", "C:policy.json", "win32"],
    ["a drive-relative path in a folder", "C:sub\\policy.json", "win32"],
    ["a relative path", "sub\\policy.json", "win32"],
    ["a dot-relative path", "./policy.json", "linux"],
    ["a Windows path, which is relative to a POSIX folder", "C:\\Users\\me\\policy.json", "linux"],
    ["a UNC path with no share", "\\\\server", "win32"],
  ] as const)("refuses %s without reading it, naming the path as the source", (_name, value, platform) => {
    let read = false;
    const load = loadPolicy({ SHADOW_POLICY: value }, { platform, readFile: () => { read = true; return DEFAULT_POLICY_TEXT; } });
    expect(load).toMatchObject({ ok: false, source: value });
    expect(!load.ok && load.error).toContain(`(${value})`);
    expect(!load.ok && load.error).toContain("fully qualified");
    expect(read).toBe(false);
  });

  it.each([
    ["a drive path", "C:\\Users\\me\\policy.json"],
    ["a drive path with forward slashes", "d:/me/policy.json"],
    ["a UNC path", "\\\\server\\share\\policy.json"],
    ["a device path", "\\\\?\\C:\\me\\policy.json"],
  ])("reads %s on Windows", (_name, value) => {
    expect(loadPolicy({ SHADOW_POLICY: value }, { ...WIN, readFile: (path) => (path === value ? DEFAULT_POLICY_TEXT : "") })).toMatchObject({ ok: true, source: value });
  });

  it("names the right source for each way in", () => {
    expect(loadPolicy({ SHADOW_POLICY: SOLE }, { ...POSIX, readFile: () => "{" })).toMatchObject({ ok: false, source: SOLE });
    expect(loadPolicy({ SHADOW_POLICY: "{" })).toMatchObject({ ok: false, source: "environment" });
  });
});

describe("matching", () => {
  const policy = ok(file([
    { cli: "agy", model: "*", kinds: ["research"] },
    { cli: "agy", model: "gemini*", kinds: ["review"] },
    { cli: "agy", model: "gemini-3*", kinds: ["test"] },
    { cli: "agy", model: "gemini-3.1-pro", kinds: ["build"] },
    { cli: "agy", model: "gemini-3-bad", blocked: true },
    { cli: "grok", model: "grok-*", kinds: ["build"] },
    { cli: "codex", model: "*", blocked: true },
    { cli: "codex", model: "gpt-6-astra", kinds: ["review"] },
  ]));
  const kinds = (cli: string, model?: string) => { const m = matchSoldier(policy, cli, model); return m.ok ? m.kinds : "refused"; };

  it("takes the exact entry over any prefix", () => expect(kinds("agy", "gemini-3.1-pro")).toEqual(["build"]));
  it("takes the longest prefix", () => {
    expect(kinds("agy", "gemini-3.5")).toEqual(["test"]);
    expect(kinds("agy", "gemini-2")).toEqual(["review"]);
    expect(kinds("agy", "other")).toEqual(["research"]);
  });
  it("lets an exact blocked entry win over a * one", () => {
    const m = matchSoldier(policy, "agy", "gemini-3-bad");
    expect(m).toMatchObject({ ok: false, blocked: true });
    expect(!m.ok && m.reason).toContain("agy gemini-3-bad");
    expect(kinds("agy", "gemini-3.1-pro-high")).toEqual(["test"]);
  });
  it("lets an exact entry beat a blocked * entry, which stops the rest of the CLI", () => {
    expect(kinds("codex", "gpt-6-astra")).toEqual(["review"]);
    expect(matchSoldier(policy, "codex", "gpt-6.1-sol")).toMatchObject({ ok: false, blocked: true });
  });
  it("refuses a model no entry matches", () => {
    const m = matchSoldier(policy, "grok", "other-4");
    expect(m).toMatchObject({ ok: false, blocked: false });
    expect(!m.ok && m.reason).toContain("no soldier policy entry");
  });
  it("matches a soldier with no model only to its CLI's * entry", () => {
    expect(kinds("agy")).toEqual(["research"]);
    expect(kinds("agy", "")).toEqual(["research"]);
    expect(kinds("grok")).toBe("refused");
  });
});

describe("narrowing by the delegate entry (ARM-9 One source per fact)", () => {
  const policy = ok(file([
    { cli: "codex", model: "*", kinds: ALL },
    { cli: "agy", model: "*", kinds: ["review", "research", "test"] },
    { cli: "agy", model: "gemini-x", kinds: ALL },
  ]));
  const who = (cli: string, model: string) => ({ key: cli, cli, model });

  it("leaves a soldier as the policy says when the delegate entry allows all of it", () => {
    expect(resolve(policy, who("codex", "a"), { roles: ["build", "review", "research", "test"], write: true })).toMatchObject({
      ok: true, kinds: ALL, readOnly: false, readOnlyBy: undefined, notes: [],
    });
  });

  it("write: false removes build, says so, and makes the soldier read-only by the delegate file", () => {
    const r = resolve(policy, who("codex", "a"), { roles: ["build", "review"], write: false });
    expect(r).toMatchObject({ ok: true, kinds: ["review"], readOnly: true, readOnlyBy: "delegate" });
    expect(r.ok && r.notes.join("\n")).toMatch(/orchestratorDelegate\.md says write: false.*soldier policy entry codex \*|soldier policy entry codex \*.*write: false/);
  });

  it("write: true never adds build to a model whose policy lacks it, and names both files", () => {
    const r = resolve(policy, who("agy", "gemini-3"), { roles: ["build", "research"], write: true });
    expect(r).toMatchObject({ ok: true, kinds: ["research"], readOnly: true, readOnlyBy: "policy" });
    const note = r.ok ? r.notes.join("\n") : "";
    expect(note).toContain("orchestratorDelegate.md");
    expect(note).toContain("soldier policy entry agy *");
  });

  it("names the policy's source as well as the delegate file, whichever way the policy came in (M2-AC13)", () => {
    const delegate = { roles: ["build", "research"], write: true };
    const widened = resolve(policy, who("agy", "gemini-3"), delegate, "C:\\owner\\policy.json");
    expect(widened).toMatchObject({ ok: true, kinds: ["research"], readOnly: true, readOnlyBy: "policy" });
    expect(widened.ok && widened.notes.join("\n")).toMatch(/orchestratorDelegate\.md.*C:\\owner\\policy\.json/);
    const inline = resolve(policy, who("agy", "gemini-3"), delegate, "environment");
    expect(inline.ok && inline.notes.join("\n")).toContain("(environment)");
    const dflt = resolve(ok(DEFAULT_POLICY_TEXT), who("agy", "x"), delegate, "default");
    expect(dflt.ok && dflt.notes.join("\n")).toContain("(default)");
    const narrowed = resolve(policy, who("codex", "a"), { roles: ["build"], write: false }, "C:\\owner\\policy.json");
    expect(narrowed.ok && narrowed.notes.join("\n")).toContain("C:\\owner\\policy.json");
  });

  it("write: true alone, with no build role, still names both files when the policy lacks build", () => {
    const r = resolve(policy, who("agy", "gemini-3"), { roles: ["research"], write: true });
    expect(r).toMatchObject({ ok: true, readOnly: true, readOnlyBy: "policy" });
    expect(r.ok && r.notes.join(" ")).toMatch(/orchestratorDelegate\.md.*soldier policy entry agy \*/);
  });

  it("widening takes both files: the policy and the delegate entry", () => {
    expect(resolve(policy, who("agy", "gemini-x"), { roles: ["research", "test"], write: false })).toMatchObject({ ok: true, readOnly: true, readOnlyBy: "delegate", kinds: ["research", "test"] });
    expect(resolve(policy, who("agy", "gemini-x"), { roles: ["build", "research"], write: true })).toMatchObject({ ok: true, readOnly: false, kinds: ["build", "research"], notes: [] });
  });

  it("removes a forbidden kind and any kind outside the roles, and never adds one", () => {
    const r = resolve(policy, who("codex", "a"), { roles: ["build", "review", "orchestrate"], forbidden: ["review"], write: true });
    expect(r).toMatchObject({ ok: true, kinds: ["build"], readOnly: false });
  });

  it("passes a refusal through, naming the blocked entry", () => {
    const blocked = ok(file([{ cli: "agy", model: "*", kinds: ["research"] }, { cli: "agy", model: "gemini-x", blocked: true }]));
    const r = resolve(blocked, who("agy", "gemini-x"), { roles: ["research"], write: false });
    expect(r).toMatchObject({ ok: false, blocked: true });
    expect(!r.ok && r.reason).toContain("agy gemini-x");
    expect(resolve(blocked, who("agy", "gemini-y"), { roles: ["research"], write: false }).ok).toBe(true);
  });

  it("the shipped delegate entries keep v1's rules under the default policy", () => {
    const def = ok(DEFAULT_POLICY_TEXT);
    expect(resolve(def, who("grok", "grok-4.7"), { roles: ["build"], forbidden: ["review"], write: true })).toMatchObject({ kinds: ["build"] });
    expect(resolve(def, who("agy", "gemini-3.1-pro-high"), { roles: ["research", "test"], write: false })).toMatchObject({ kinds: ["research", "test"], readOnly: true });
  });
});

describe("review 272 C2: a JSON error names its reason and place, never the policy's own text", () => {
  const SECRET = "claude-secret-model";
  const bad: Array<[string, string]> = [
    ["a model with no quotes", `{"version":1,"models":[{"cli":"claude","model":${SECRET},"kinds":["review"]}]}`],
    ["a trailing comma", `{"version":1,"models":[{"cli":"claude","model":"${SECRET}",}]}`],
    ["a string that never ends", `{"version":1,"models":[{"cli":"claude","model":"${SECRET}`],
    ["a missing colon", `{"version":1,"models":[{"cli" "${SECRET}"}]}`],
    ["an empty file after the brace", "{"],
  ];
  it.each(bad)("%s", (_name, text) => {
    const load = parsePolicy(text, "environment");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(load.error).toMatch(/^soldier policy \(environment\): not valid JSON \([a-z -]+( at position \d+( \(line \d+ column \d+\))?)?\)$/);
    expect(load.error).not.toContain(SECRET);
    expect(load.error).not.toContain("claude");
  });
});

describe("review 272 C2: a value that is not a path never becomes the source label", () => {
  it.each([
    ["inline JSON in quotes (cmd keeps them)", `"{"version":1,"models":[{"cli":"claude","model":"secret-model"}]}"`],
    ["inline JSON in single quotes", `'{"version":1,"models":[{"cli":"claude","model":"secret-model"}]}'`],
    ["an inline array", `[{"cli":"claude","model":"secret-model"}]`],
  ])("%s is labelled environment", (_name, value) => {
    const load = loadPolicy({ SHADOW_POLICY: value }, POSIX);
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(load.source).toBe("environment");
    expect(load.error).toContain("fully qualified");
    expect(load.error).not.toContain("secret-model");
  });
  it("still names a relative path as the source", () => {
    const load = loadPolicy({ SHADOW_POLICY: "policy.json" }, POSIX);
    expect(!load.ok && load.source).toBe("policy.json");
  });
});
