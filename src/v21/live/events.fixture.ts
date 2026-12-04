// Recorded post office events for the fold tests (and T2/T3 later). Shapes follow src/v2/postOffice.ts and channel.ts.
import type { OfficeEvent } from "../../v2/postOffice.js";

/** What `army()` answers: Iron and Igris, neither started. */
export const ARMY_CLOSED = [
  { key: "iron", name: "Iron", cli: "claude", model: "sonnet", state: "closed", supported: true, restarts: 0 },
  { key: "igris", name: "Igris", cli: "codex", model: "gpt-6.1-sol", state: "closed", supported: false, restarts: 0 },
];
export const armyWith = (iron: string, igris = "closed") => [{ ...ARMY_CLOSED[0]!, state: iron }, { ...ARMY_CLOSED[1]!, state: igris }];

export const opened = (soldier: string, session = "s-1"): OfficeEvent => ({ soldier, type: "opened", data: { session, cwd: "/w" } });
export const approval = (soldier: string, id = "r1", tool = "Bash", input: unknown = { command: "npm run lint -- --fix" }): OfficeEvent =>
  ({ soldier, type: "approval", data: { type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, input } } });
export const delivery = (soldier: string, usage?: unknown, state = "answered"): OfficeEvent =>
  ({ soldier, type: "delivery", data: { state, result: { status: state === "answered" ? "completed" : "interrupted", text: "done", summary: "toggle added", ...(usage ? { usage } : {}) } } });

/** A turn that edits a file, then ends with a reported cost. */
export const TURN: OfficeEvent[] = [
  opened("iron"),
  { soldier: "iron", type: "turn_started", data: { text: "add the dark-mode toggle" } },
  { soldier: "iron", type: "text", data: "Looking at the settings page" },
  { soldier: "iron", type: "tool_call", data: { id: "t1", name: "Edit", input: {} } },
  { soldier: "iron", type: "usage", data: { scope: "main", contextTokens: 112_000, raw: {} } },
  { soldier: "iron", type: "tool_result", data: { id: "t1" } },
  { soldier: "iron", type: "turn_end", data: { status: "completed", contextTokens: 112_000 } },
  delivery("iron", { costUsd: 0.41, raw: {} }),
];
