import React from "react";
import { renderToString } from "ink";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { formatElapsed, WorkingLine } from "./Dashboard.js";

describe("the waiting lines", () => {
  it("shows a spinner while waiting and a mark once done, with the time taken", () => {
    const line = (done?: "ok" | "error") =>
      stripVTControlCharacters(renderToString(React.createElement(WorkingLine, { work: { label: "grok [build] is working", startedAt: 0, done }, now: 65_000, tick: 3 })));
    expect(line()).toBe("⠸ grok [build] is working  1:05");
    expect(line("ok")).toBe("✓ grok [build] is working  1:05");
    expect(line("error")).toBe("✗ grok [build] is working  1:05");
  });

  it("formats elapsed time as m:ss, or h:mm:ss past an hour", () => {
    expect(formatElapsed(-1)).toBe("0:00");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
  });
});
