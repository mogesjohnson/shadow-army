import { describe, expect, it } from "vitest";
import { POLICY_FILES } from "./trust.js";
import { isTrustRow, policyRowLines, SOLDIER_POLICY, trustHashes, TRUST_FILE_NAMES, type TrustRow } from "./trustRows.js";

const A = "a".repeat(64);

describe("the trust card's rows, as `sa live` and the mod share them (F9)", () => {
  it("names exactly the policy files the trust store tracks", () => {
    expect([...TRUST_FILE_NAMES].sort()).toEqual([...POLICY_FILES].sort());
  });

  it("takes Claude Code's project settings rows by their exact `/` names, and no look-alike (#240)", () => {
    const row = (name: string) => ({ kind: "file", name, state: "new", hash: A });
    expect(isTrustRow(row(".claude/settings.json"))).toBe(true);
    expect(isTrustRow({ kind: "file", name: ".claude/settings.json", state: "gone", hash: "" })).toBe(true);
    for (const name of [".claude\\settings.json", ".claude/settings.json.bak", "claude/settings.json", ".claude/settings", "settings.json"]) expect(isTrustRow(row(name)), name).toBe(false);
  });

  it("takes no row for the git-ignored .claude/settings.local.json, which no soldier reads (review 294 C2)", () => {
    expect(TRUST_FILE_NAMES).not.toContain(".claude/settings.local.json");
    for (const state of ["new", "changed", "gone"]) expect(isTrustRow({ kind: "file", name: ".claude/settings.local.json", state, hash: A }), state).toBe(false);
  });

  it("gives a gone row the last trusted hash or none, and every other file row a full hash", () => {
    const file = (state: string, hash: unknown) => ({ kind: "file", name: "rules.md", state, hash });
    for (const [state, hash, ok] of [
      ["gone", A, true], ["gone", "", true], ["gone", "abc", false], ["gone", A.toUpperCase(), false], ["gone", undefined, false],
      ["new", A, true], ["new", "", false], ["changed", A, true], ["changed", "", false], ["changed", `${A}0`, false], ["trusted", A, false],
    ] as const) expect(isTrustRow(file(state, hash)), `${state} ${String(hash).slice(0, 5)}`).toBe(ok);
  });

  it("sends each file row's hash in row order, a gone row's empty one included, and nothing for other rows", () => {
    const rows: TrustRow[] = [
      { kind: "file", name: "agent.md", state: "new", hash: A },
      { kind: "soldier", name: "Kaisel", cli: "claude", model: "opus", autonomy: "auto" },
      { kind: "file", name: "rules.md", state: "gone", hash: "" },
      { kind: "server", file: ".mcp.json", name: "docs", target: "npx docs" },
    ];
    expect(trustHashes(rows)).toEqual([A, ""]);
  });

  it("takes the soldier policy as a file row with a source, never gone, and keeps source and changes off other files", () => {
    const policy = { kind: "file", name: SOLDIER_POLICY, state: "new", hash: A, source: "environment" };
    const change = { soldier: "Tusk", cli: "agy", model: "gemini-x", change: "build added" };
    for (const [row, ok] of [
      [policy, true], [{ ...policy, state: "changed", changes: [change] }, true], [{ ...policy, state: "gone" }, false],
      [{ ...policy, source: undefined }, false], [{ ...policy, source: "" }, false], [{ ...policy, hash: "" }, false],
      [{ ...policy, changes: [{ ...change, change: "" }] }, false], [{ ...policy, changes: change }, false], [{ ...policy, soldier: "Tusk" }, false],
      [{ kind: "file", name: "rules.md", state: "new", hash: A, source: "x" }, false], [{ kind: "file", name: "rules.md", state: "new", hash: A, changes: [] }, false],
    ] as const) expect(isTrustRow(row), JSON.stringify(row).slice(0, 80)).toBe(ok);
    expect(trustHashes([policy as TrustRow])).toEqual([A]);
  });

  it("draws the policy row once per changed soldier, escaping the text that came from files", () => {
    const row = { kind: "file" as const, name: SOLDIER_POLICY, state: "changed" as const, hash: A, source: "/p\n.json" };
    const escape = (text: string) => text.replace(/\n/g, "\\n");
    expect(policyRowLines(row, escape)).toEqual([`soldier policy · /p\\n.json · changed · ${A.slice(0, 12)}`]);
    const changes = [{ soldier: "Tusk", cli: "agy", model: "gemini-x", change: "build added" }, { soldier: "Igris", cli: "codex", model: "o3", change: "build removed" }];
    expect(policyRowLines({ ...row, changes }, escape)).toEqual([
      `soldier policy · /p\\n.json · changed · ${A.slice(0, 12)} · Tusk · agy · gemini-x · build added`,
      `soldier policy · /p\\n.json · changed · ${A.slice(0, 12)} · Igris · codex · o3 · build removed`,
    ]);
  });
});
