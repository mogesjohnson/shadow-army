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
  it("shortens a missing-file error's source path, in both places, and keeps the reason and the decision", () => {
    const path = "C:\\Users\\jsmith\\OneDrive - Contoso (work)\\Documents\\shadow\\policies\\team-a\\policy.json";
    const line = boundPolicyLine(`soldier policy (${path}): cannot be read (ENOENT: no such file or directory, open '${path}'); no soldier starts until it is fixed and the post office starts again`);
    expect(line.length).toBeLessThanOrEqual(POLICY_LINE_MAX);
    expect(line.startsWith("soldier policy (…/policy.json): cannot be read (ENOENT")).toBe(true);
    expect(line).toContain("open '…/policy.json')");
    expect(line.endsWith("no soldier starts until it is fixed and the post office starts again")).toBe(true);
  });
  it("keeps the reason when the source path ends in a separator, or the error names no path (EISDIR)", () => {
    const dir = "C:\\Users\\jsmith\\OneDrive - Contoso (work)\\Documents\\shadow army\\policies\\team-a\\archive\\";
    const line = boundPolicyLine(`soldier policy (${dir}): cannot be read (EISDIR: illegal operation on a directory, read); ${DECISION}`);
    expect(line.length).toBeLessThanOrEqual(POLICY_LINE_MAX);
    expect(line).toContain("cannot be read (EISDIR");
    expect(line.endsWith(DECISION)).toBe(true);
  });
  it("leaves a source path that fits whole", () => {
    const line = boundPolicyLine("soldier policy (C:\\a (b)\\policy.json): cannot be read (ENOENT); no soldier starts");
    expect(line).toBe("soldier policy (C:\\a (b)\\policy.json): cannot be read (ENOENT); no soldier starts");
  });
  it("cuts any very long line to the limit, ending as it ended", () => {
    const line = boundPolicyLine(`${"x".repeat(900)} the end`);
    expect(line).toHaveLength(POLICY_LINE_MAX);
    expect(line.endsWith("the end")).toBe(true);
  });
});
