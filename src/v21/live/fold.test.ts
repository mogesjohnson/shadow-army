import { describe, expect, it } from "vitest";
import type { OfficeEvent } from "../../v2/postOffice.js";
import { ARMY_CLOSED, TURN, approval, armyWith, delivery, opened } from "./events.fixture.js";
import { NEAR_TOKENS, dropDecision, emptyFold, fold, noteSend, stateOf, toView, withArmy, type FoldState } from "./fold.js";

const run = (events: OfficeEvent[], from: FoldState = withArmy(emptyFold(), ARMY_CLOSED)) => events.reduce((s, e) => fold(s, e), from);
const stateOfId = (s: FoldState, id: string) => toView(s, 100).view.soldiers.find((x) => x.id === id)!;

describe("army and soldier states", () => {
  it("lists every soldier from army(), not started", () => {
    const v = toView(withArmy(emptyFold(), ARMY_CLOSED), 100).view;
    expect(v.soldiers.map((x) => [x.id, x.state, x.host])).toEqual([["iron", "off", "claude"], ["igris", "off", "codex"]]);
    expect(v.soldiers[0]!.tag).toBe("Ir");
  });
  it("opened -> idle; tool call -> work; turn end -> idle", () => {
    let s = run([opened("iron")]);
    expect(stateOfId(s, "iron").state).toBe("idle");
    s = run([{ soldier: "iron", type: "tool_call", data: { name: "Edit" } }], s);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "work", task: "Edit" });
    s = run([{ soldier: "iron", type: "turn_end", data: { status: "completed" } }], s);
    expect(stateOfId(s, "iron").state).toBe("idle");
  });
  it("review 299 C1: a PO-8 hold after turn_end is work until delivery; its end or a down soldier changes nothing", () => {
    const held: OfficeEvent = { soldier: "iron", type: "background_work", data: { tasks: ["b1"], processes: [] } };
    let s = run([opened("iron"), { soldier: "iron", type: "turn_end", data: { status: "completed" } }, held]);
    expect(stateOfId(s, "iron").state).toBe("work");
    s = run([{ soldier: "iron", type: "background_work", data: { ended: true, joined: [] } }], s);
    expect(stateOfId(s, "iron").state).toBe("work");
    expect(stateOfId(run([delivery("iron")], s), "iron").state).toBe("idle");
    expect(stateOfId(run([{ soldier: "iron", type: "down", data: { reason: "x" } }, held], s), "iron").state).toBe("down");
  });
  it("context at the bar reads as near, from usage events and turn_end", () => {
    const s = run([opened("iron"), { soldier: "iron", type: "usage", data: { scope: "main", contextTokens: NEAR_TOKENS } }]);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "near", tokensK: 150 });
    expect(stateOfId(run([opened("iron"), { soldier: "iron", type: "usage", data: { scope: "auxiliary", contextTokens: 999_999 } }]), "iron").state).toBe("idle");
  });
  it("an approval is wait until the turn ends; the decision carries the tool and command", () => {
    const s = run([opened("iron"), approval("iron")]);
    expect(toView(s, 100).view.decisions).toEqual([{ id: "r1", soldier: "iron", question: "Run Bash? npm run lint -- --fix", answers: ["1 yes", "2 yes, and don't ask again", "3 no"] }]);
    expect(toView(s, 100).messages.at(-1)).toMatchObject({ from: "iron", to: "you", kind: "ask", status: "waiting" });
    const done = run([{ soldier: "iron", type: "turn_end", data: {} }], s);
    expect(stateOfId(done, "iron").state).toBe("idle");
    expect(toView(done, 100).view.decisions).toEqual([]);
    expect(toView(done, 100).messages.at(-1)!.status).toBe("answered");
  });
  it("answering a decision drops it; a repeated approval is not listed twice", () => {
    let s = run([opened("iron"), approval("iron"), approval("iron")]);
    expect(s.decisions).toHaveLength(1);
    s = dropDecision(s, "iron", "r1");
    expect(s.decisions).toEqual([]);
    expect(stateOfId(s, "iron").state).toBe("idle");
    expect(dropDecision(s, "iron", "nope")).toBe(s);
  });
  it("down, then restarted; session_closed and shutdown -> off", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "down", data: { reason: "3 crashes within 10 minutes" } }]);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "down", task: "3 crashes within 10 minutes" });
    s = run([{ soldier: "iron", type: "restarted", data: { attempt: 1 } }], s);
    expect(stateOfId(s, "iron").state).toBe("idle");
    expect(stateOfId(run([{ soldier: "iron", type: "session_closed", data: {} }], s), "iron").state).toBe("off");
    expect(stateOfId(run([{ type: "shutdown", data: {} }], s), "iron").state).toBe("off");
  });
  it("trust_wait -> held with the line, until restarted", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "trust_wait", data: { line: "iron not restarted: the army waits for you to trust this folder's Shadow Army files" } }]);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "held", task: expect.stringContaining("not restarted") });
    s = run([{ soldier: "iron", type: "restarted", data: { attempt: 1 } }], s);
    expect(stateOfId(s, "iron").state).toBe("idle");
  });
  it("a later down replaces the trust line with its reason; the trust note clips at 60", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "trust_wait", data: { line: "x".repeat(100) } }]);
    expect(stateOfId(s, "iron").task).toHaveLength(60);
    s = run([{ soldier: "iron", type: "down", data: { reason: "3 crashes within 10 minutes" } }], s);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "down", task: "3 crashes within 10 minutes" });
  });
  it("review 250 C4: an army() snapshot reporting the soldier down drops its trust line for the reason", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "trust_wait", data: { line: "waiting for you to trust this folder" } }]);
    s = withArmy(s, [{ key: "iron", name: "iron", cli: "claude", model: "m", state: "down" }]);
    const x = stateOfId(s, "iron");
    expect(x.state).toBe("down");
    expect(x.task).not.toContain("trust");
  });
  it("shows prep, cold and start nowhere: stateOf has no event for them", () => {
    expect(stateOf({ id: "a", name: "A", cli: "c", model: "m", life: "idle", tokens: 0, task: "" }, false)).toBe("idle");
  });
});

describe("simulations", () => {
  it("stream dies: closed without turn_end -> down, and its question goes", () => {
    const s = run([opened("iron"), approval("iron"), { soldier: "iron", type: "closed", data: { code: 1 } }]);
    expect(stateOfId(s, "iron").state).toBe("down");
    expect(s.decisions).toEqual([]);
  });
  it("rate_limit shows the reset time as err; the next turn clears it", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "error", data: { kind: "rate_limit", message: "slow down", resetAt: "15:00" } }]);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "err", task: "rate limited, resets 15:00" });
    s = noteSend(s, "iron", "again"); // the office logs turn_started but never emits it: the send begins the turn
    expect(stateOfId(s, "iron").state).toBe("work");
  });
  it("the first stream event of an unsent turn clears a handoff fault and its card", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "error", data: { kind: "context_overflow", message: "context full" } }, delivery("iron")]);
    expect(stateOfId(s, "iron").state).toBe("ready");
    s = run([{ soldier: "iron", type: "thinking", data: "hm" }], s);
    expect(stateOfId(s, "iron").state).toBe("work");
    expect(s.handoffs).toEqual([]);
  });
  it("down then a late interrupted delivery or turn_end keeps down and its reason (real order)", () => {
    const down = run([opened("iron"), { soldier: "iron", type: "tool_call", data: { name: "Edit" } }, { soldier: "iron", type: "down", data: { reason: "3 crashes within 10 minutes" } }]);
    for (const late of [delivery("iron", undefined, "interrupted"), { soldier: "iron", type: "turn_end", data: { status: "interrupted" } }]) {
      expect(stateOfId(run([late], down), "iron")).toMatchObject({ state: "down", task: "3 crashes within 10 minutes" });
    }
    const closed = run([opened("iron"), { soldier: "iron", type: "closed", data: { reason: { kind: "transport", message: "stdout ended" } } }, delivery("iron", undefined, "interrupted")]);
    expect(stateOfId(closed, "iron")).toMatchObject({ state: "down", task: "stdout ended" });
    expect(closed.answered).toBe(1);
  });
  it("a closed reason that is a NativeError object shows its message, not unknown", () => {
    const s = run([opened("iron"), { soldier: "iron", type: "closed", data: { reason: { kind: "other" } } }]);
    expect(stateOfId(s, "iron").task).toBe("other");
  });
  it("login_needed -> auth; transport and other -> err; context_overflow -> handoff ready with a card", () => {
    const err = (kind: string) => stateOfId(run([opened("iron"), { soldier: "iron", type: "error", data: { kind, message: "m" } }]), "iron").state;
    expect(err("login_needed")).toBe("auth");
    expect(err("transport")).toBe("err");
    expect(err("other")).toBe("err");
    expect(err("brand_new_kind")).toBe("err");
    const s = run([opened("iron"), { soldier: "iron", type: "usage", data: { scope: "main", contextTokens: 181_000 } }, { soldier: "iron", type: "error", data: { kind: "context_overflow", message: "context full" } }]);
    expect(stateOfId(s, "iron").state).toBe("ready");
    expect(toView(s, 100).view.handoffs).toEqual([{ soldier: "iron", tokensK: 181, summary: "context full" }]);
  });
  it("a retry notice is not an error", () => {
    const s = run([opened("iron"), { soldier: "iron", type: "text", data: "x" }, { soldier: "iron", type: "notice", data: { kind: "retry", message: "retrying" } }]);
    expect(stateOfId(s, "iron").state).toBe("work");
  });
  it("late events for a closed or unknown soldier are dropped", () => {
    const closed = run([opened("iron"), { soldier: "iron", type: "session_closed", data: {} }]);
    const late = run([approval("iron"), { soldier: "iron", type: "tool_call", data: { name: "Edit" } }, delivery("iron", { costUsd: 5 }), approval("ghost")], closed);
    expect(late).toEqual(closed);
    expect(stateOfId(late, "iron").state).toBe("off");
  });
  it("army() wins over folded state", () => {
    const s = run([opened("iron"), approval("iron"), { soldier: "iron", type: "usage", data: { scope: "main", contextTokens: 90_000 } }]);
    const idle = withArmy(s, armyWith("idle"));
    expect(idle.decisions).toEqual([]);
    expect(stateOfId(idle, "iron").state).toBe("idle");
    expect(stateOfId(idle, "iron").tokensK).toBe(90);
    expect(stateOfId(withArmy(s, armyWith("closed")), "iron")).toMatchObject({ state: "off", tokensK: 0 });
    expect(stateOfId(withArmy(s, armyWith("down")), "iron").state).toBe("down");
    expect(withArmy(s, armyWith("working")).decisions).toHaveLength(1);
    expect(withArmy(s, "garbage")).toBe(s);
    expect(withArmy(s, [{ key: "only", cli: "claude", state: "idle" }]).soldiers.map((x) => x.id)).toEqual(["only"]);
  });
  it("other CLIs with missing fields show unknown and do not throw", () => {
    const events: OfficeEvent[] = [
      opened("igris"),
      { soldier: "igris", type: "approval", data: {} },
      { soldier: "igris", type: "approval", data: { request_id: 7, request: "x" } },
      { soldier: "igris", type: "tool_call", data: null },
      { soldier: "igris", type: "usage", data: "weird" },
      { soldier: "igris", type: "error", data: undefined },
      { soldier: "igris", type: "delivery", data: { state: "answered" } },
      { soldier: "igris", type: "turn_end", data: 5 },
      { soldier: "grok", type: "text", data: undefined },
    ];
    const s = run(events);
    expect(s.soldiers.find((x) => x.id === "igris")).toBeDefined();
    const q = run([opened("igris"), { soldier: "igris", type: "approval", data: {} }]).decisions[0]!.question;
    expect(q).toBe("Run unknown?");
    expect(run([opened("igris"), { soldier: "igris", type: "error", data: undefined }]).soldiers.find((x) => x.id === "igris")!.fault!.note).toContain("unknown");
    expect(withArmy(emptyFold(), [{ key: "z" }]).soldiers[0]).toMatchObject({ cli: "unknown", model: "unknown", name: "z" });
  });
  it("text from a soldier is made safe", () => {
    const s = run([opened("iron"), approval("iron", "r1", "Bash", { command: "rm\u202E -rf\u001b[2J" })]);
    expect(s.decisions[0]!.question).toBe("Run Bash? rm<U+202E> -rf<U+001B>[2J");
  });
});

describe("briefs and messages", () => {
  it("sums only the costs the CLI reported", () => {
    const s = run(TURN, noteSend(run([]), "iron", "add the dark-mode toggle"));
    expect(toView(s, 100).briefs).toEqual({ sent: 1, answered: 1, queued: 0, costUsd: 0.41 });
    expect(toView(s, 100).messages.at(-1)).toMatchObject({ from: "iron", to: "monarch", kind: "summary", status: "answered", text: "summary · toggle added" });
    const two = run([delivery("iron", { costUsd: 0.1 }), delivery("iron", { costUsd: 0.25 })], s);
    expect(toView(two, 100).briefs.costUsd).toBeCloseTo(0.76);
  });
  it("leaves cost out when none was reported, and never adds an estimate", () => {
    const none = run([opened("iron"), delivery("iron")]);
    expect("costUsd" in toView(none, 100).briefs).toBe(false);
    const est = run([opened("iron"), delivery("iron", { costUsd: 9, costSource: "native_cli_estimate" })]);
    expect("costUsd" in toView(est, 100).briefs).toBe(false);
    expect(toView(est, 100).briefs.answered).toBe(1);
  });
  it("an interrupted delivery is delivered, not answered; noteSend records a brief", () => {
    const s = noteSend(run([opened("iron"), delivery("iron", undefined, "interrupted")]), "iron", "review the toggle", "14:31:02");
    expect(toView(s, 100).messages.map((m) => [m.kind, m.status])).toEqual([["summary", "delivered"], ["brief", "delivered"]]);
    expect(toView(s, 100).briefs.sent).toBe(1);
  });
  it("keeps the last 200 messages and carries width and ascii", () => {
    let s = run([opened("iron")]);
    for (let i = 0; i < 230; i++) s = noteSend(s, "iron", `b${i}`);
    expect(s.messages).toHaveLength(200);
    expect(toView(s, 72, true).view).toMatchObject({ width: 72, ascii: true });
  });
});

describe("review 202 C1 and C3", () => {
  const err: OfficeEvent = { soldier: "iron", type: "error", data: { kind: "transport", message: "unparseable line" } };
  it("C1: a mid-turn error keeps the open question; delivery then closes it", () => {
    let s = run([opened("iron"), approval("iron"), err]);
    expect(s.decisions).toHaveLength(1);
    expect(s.messages.some((m) => m.kind === "ask" && m.status === "waiting")).toBe(true);
    s = run([delivery("iron")], s);
    expect(s.decisions).toEqual([]);
  });
  it("C3: near-handoff scales with a reported window (usage or army()); 200k otherwise", () => {
    const use = (tokens: number, contextWindow?: number): OfficeEvent => ({ soldier: "iron", type: "usage", data: { scope: "main", contextTokens: tokens, ...(contextWindow ? { contextWindow } : {}) } });
    expect(stateOfId(run([opened("iron"), use(NEAR_TOKENS)]), "iron").state).toBe("near");
    expect(stateOfId(run([opened("iron"), use(NEAR_TOKENS, 1_000_000)]), "iron").state).toBe("idle");
    expect(stateOfId(run([opened("iron"), use(750_000, 1_000_000)]), "iron").state).toBe("near");
    const s = withArmy(run([opened("iron"), use(NEAR_TOKENS)]), [{ ...ARMY_CLOSED[0]!, state: "idle", contextWindow: 1_000_000 }]);
    expect(stateOfId(s, "iron").state).toBe("idle");
  });
});

describe("review 203 C1 and C2", () => {
  // The result line of a 1M claude soldier, as claude.ts now emits it on the turn's usage.
  const turnUsage: OfficeEvent = { soldier: "iron", type: "usage", data: { scope: "turn", inputTokens: 700000, outputTokens: 5, contextWindow: 1_000_000, raw: { modelUsage: { "claude-opus-5-5[1m]": { contextWindow: 1_000_000 } } } } };
  it("C1: a turn usage event's contextWindow sets the soldier's window, so 750k of 1M is near and 150k is not", () => {
    const use = (tokens: number): OfficeEvent => ({ soldier: "iron", type: "usage", data: { scope: "main", contextTokens: tokens } });
    expect(stateOfId(run([opened("iron"), use(NEAR_TOKENS), turnUsage]), "iron").state).toBe("idle");
    expect(stateOfId(run([opened("iron"), turnUsage, use(750_000)]), "iron").state).toBe("near");
    expect(stateOfId(run([opened("iron"), use(NEAR_TOKENS), { ...turnUsage, data: { scope: "turn", inputTokens: 1 } }]), "iron").state).toBe("near");
  });
  it("C2: an open question wins over a mid-turn error, and answering it clears the error", () => {
    const err: OfficeEvent = { soldier: "iron", type: "error", data: { kind: "transport", message: "unparseable line" } };
    let s = run([opened("iron"), approval("iron"), err]);
    expect(stateOfId(s, "iron").state).toBe("wait");
    s = dropDecision(s, "iron", "r1");
    expect(stateOfId(s, "iron").state).not.toBe("err");
  });
});

describe("the policy start lines (ARM-9)", () => {
  const lines: OfficeEvent[] = [
    { type: "policy", data: { source: "default", hash: "abcdef123456", message: "soldier policy · default · abcdef123456" } },
    { soldier: "iron", type: "soldier_policy", data: { entry: "claude *", kinds: ["review"], readOnly: true, message: "iron · claude sonnet · entry claude * · review · read-only (orchestratorDelegate.md)" } },
    { soldier: "iron", type: "policy_note", data: { message: "iron: orchestratorDelegate.md allows build, but the policy holds" } },
  ];
  it("shows each line in the messages, before the soldier opens and with no soldier named", () => {
    const s = run(lines);
    expect(s.messages.map((m) => [m.from, m.text])).toEqual([
      ["office", "soldier policy · default · abcdef123456"],
      ["office", "iron · claude sonnet · entry claude * · review · read-only (orchestratorDelegate.md)"],
      ["office", "iron: orchestratorDelegate.md allows build, but the policy holds"],
    ]);
    expect(stateOfId(s, "iron").state).toBe("off");
  });
  it("shows a policy that failed to load by its message, and drops an event with no message", () => {
    const s = run([{ type: "policy", data: { source: "environment", error: "SHADOW_POLICY is empty", message: "soldier policy (environment): SHADOW_POLICY is empty" } }, { type: "policy", data: { source: "x" } }, { soldier: "iron", type: "policy_note", data: "nope" }]);
    expect(s.messages.map((m) => m.text)).toEqual(["soldier policy (environment): SHADOW_POLICY is empty"]);
  });
  it("bounds a long note to 200 characters with its decision still at the end, and shows controls as <U+..> placeholders", () => {
    const note = `iron: orchestratorDelegate.md allows build, but the soldier policy entry claude * (${"C:\\Users\\owner\\policies\\team\\".repeat(8)}policy.json) doesn't, so the policy holds and it takes no build`;
    const s = run([{ soldier: "iron", type: "policy_note", data: { message: note } }, { type: "policy", data: { message: "a\u202eb" } }]);
    expect(s.messages[0]!.text).toMatch(/\(…\/policy\.json\) doesn't, so the policy holds and it takes no build$/);
    expect(s.messages.every((m) => m.text.length <= 200)).toBe(true);
    expect(s.messages[1]!.text).toBe("a<U+202E>b");
  });
});

describe("SES-4 handoff (M4-AC2)", () => {
  const handoff = (state: string, extra: Record<string, unknown> = {}): OfficeEvent => ({ soldier: "iron", type: "handoff", data: { state, ...extra } });
  it("preparing, then ready (bold, needs the owner, its card listed), then closed by the choice", () => {
    let s = run([opened("iron"), { soldier: "iron", type: "usage", data: { scope: "main", contextTokens: 181_000, raw: {} } }, handoff("preparing handoff")]);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "prep", task: "writing its handoff summary; messages held" });
    // The summary request's own turn keeps the state until the card is ready.
    s = run([{ soldier: "iron", type: "text", data: "working on" }, { soldier: "iron", type: "turn_end", data: { status: "completed" } }], s);
    expect(stateOfId(s, "iron").state).toBe("prep");
    s = run([handoff("handoff ready")], s);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "ready", task: "handoff summary saved" });
    expect(toView(s, 100).view.handoffs).toEqual([{ soldier: "iron", tokensK: 181, summary: "handoff summary saved" }]);
    // An army refresh (a restart's) keeps the open card.
    s = withArmy(s, armyWith("idle"));
    expect(stateOfId(s, "iron").state).toBe("ready");
    s = run([handoff("closed", { choice: "kept going" })], s);
    expect(stateOfId(s, "iron").state).toBe("near") // kept going at 181k: still past near handoff;
    expect(toView(s, 100).view.handoffs).toEqual([]);
  });
  it("a ready card without a summary carries its reason; a fresh session clears it", () => {
    let s = run([opened("iron"), handoff("preparing handoff"), handoff("handoff ready", { reason: "the turn was stopped" })]);
    expect(stateOfId(s, "iron")).toMatchObject({ state: "ready", task: "no handoff summary: the turn was stopped" });
    expect(toView(s, 100).view.handoffs[0]).toMatchObject({ reason: "the turn was stopped" });
    s = run([opened("iron", "s-2")], s);
    expect(stateOfId(s, "iron").state).toBe("idle");
  });
});
