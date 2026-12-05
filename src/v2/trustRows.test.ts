import { describe, expect, it } from "vitest";
import { POLICY_FILES } from "./trust.js";
import { isTrustRow, trustHashes, TRUST_FILE_NAMES, type TrustRow } from "./trustRows.js";

const A = "a".repeat(64);

describe("the trust card's rows, as `sa live` and the mod share them (F9)", () => {
  it("names exactly the policy files the trust store tracks", () => {
    expect([...TRUST_FILE_NAMES].sort()).toEqual([...POLICY_FILES].sort());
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
});
