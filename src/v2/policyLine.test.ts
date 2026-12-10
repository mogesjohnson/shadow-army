import { describe, expect, it } from "vitest";
import { boundPolicyLine, POLICY_LINE_MAX } from "./policyLine.js";

const DECISION = "so the policy holds and it takes no build";
const NESTED = "C:\\Users\\owner\\policies\\team\\shadow\\".repeat(6);

describe("boundPolicyLine (review 272 C1, C2)", () => {
  it("leaves a short line as it is", () => {
    expect(boundPolicyLine("soldier policy · default · abcdef123456")).toBe("soldier policy · default · abcdef123456");
  });
  it("puts a line on one line, with controls as placeholders", () => {
    expect(boundPolicyLine("a\u001b[2Jb\nc\t d")).toBe("a\\u{1b}[2Jb c d");
  });
  it("shortens a long path in parentheses to its file name and keeps the decision", () => {
    const line = boundPolicyLine(`scout: orchestratorDelegate.md allows build, but the soldier policy entry claude * (${NESTED}policy.json) doesn't, ${DECISION}`);
    expect(line).toContain("(…/policy.json)");
    expect(line.endsWith(DECISION)).toBe(true);
    expect(line).not.toContain("…" + "…");
  });
  it("keeps the start and the end of a missing-file error whose path is in it twice, and one with parentheses in the path", () => {
    const path = "C:\\Users\\jsmith\\OneDrive - Contoso (work)\\Documents\\shadow\\policies\\team-a\\policy.json";
    const line = boundPolicyLine(`soldier policy (${path}): cannot be read (ENOENT: no such file or directory, open '${path}'); no soldier starts until it is fixed and the post office starts again`);
    expect(line.length).toBeLessThanOrEqual(POLICY_LINE_MAX);
    expect(line.startsWith("soldier policy (C:\\Users")).toBe(true);
    expect(line.endsWith("no soldier starts until it is fixed and the post office starts again")).toBe(true);
  });
  it("cuts any very long line to the limit, ending as it ended", () => {
    const line = boundPolicyLine(`${"x".repeat(900)} the end`);
    expect(line).toHaveLength(POLICY_LINE_MAX);
    expect(line.endsWith("the end")).toBe(true);
  });
});
