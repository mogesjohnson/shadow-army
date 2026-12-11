import type { ChannelOptions, NativeError, TurnUsage } from "./channel.js";
import { AcpChannel, acpNativeError, number, object, string, type AcpChannelOptions, type Frame } from "./acp.js";
export { CANCELLED_OUTCOME, MAX_BAD_LINES_IN_A_ROW } from "./acp.js";

/** CH-8: the grok version this adapter's frames were read from (probe P-1 and spike S6, `grok agent stdio`). */
export const GROK_FIXTURE_VERSION = "1.0.70";

/** CH-9: `resumeSessionId` reopens the session with `session/load`. */
export type GrokChannelOptions = AcpChannelOptions;

/** CH-4, CH-7: grok's permission flags for each autonomy level, as v1's `grokAccess` passes them for a turn that doesn't write. */
export function grokAgentFlags(autonomy: ChannelOptions["autonomy"]): string[] {
  if (autonomy === "full") return ["--always-approve"];
  if (autonomy === "auto") return ["--permission-mode", "auto"];
  return ["--permission-mode", "plan"];
}

/**
 * CH-4: `grok <flags> agent --no-leader stdio`, on every start and resume, so `~/.grok/config.toml`'s `permission_mode` never applies.
 * `--permission-mode` is a top-level option that `grok agent` rejects (exit 2), so the flags go before `agent`. `--no-leader`
 * starts the soldier's own agent even when the owner's config turns leader mode on, which would run it in a shared process
 * outside its containment (PO-9, PO-11); it disables no vendor safeguard.
 */
export function grokArgs(options: Pick<ChannelOptions, "autonomy" | "command">): string[] {
  return [...(options.command?.args ?? []), ...grokAgentFlags(options.autonomy), "agent", "--no-leader", "stdio"];
}

/** CH-8: classify a grok JSON-RPC error; the vendor's message is kept word for word. */
export function grokNativeError(error: unknown): NativeError {
  return acpNativeError("grok", error);
}

/**
 * Section 5.1, CH-4: a turn's figures from its prompt result's `_meta.usage`, one report per turn. grok's `inputTokens` is
 * taken to hold `cachedReadTokens`, as xAI's API counts prompt tokens, so the uncached input is the difference; the contract
 * fixture (VER-4) settles it. Nothing reported is "not reported", never a turn that cost nothing.
 */
export function grokTurnUsage(meta: unknown, model?: string): TurnUsage | undefined {
  const usage = object(object(meta)?.usage);
  if (!usage) return undefined;
  const input = number(usage.inputTokens), cached = number(usage.cachedReadTokens), output = number(usage.outputTokens);
  // A cost of 0 beside tokens is "not reported", never a free turn; only a field named in dollars is read.
  const cost = number(usage.costUsd) || undefined;
  if (input === undefined && output === undefined && cost === undefined) return undefined;
  // Where the cached figure is larger than the input, the input cannot hold it, so it is kept as reported.
  const holdsCached = input !== undefined && cached !== undefined && cached <= input;
  return {
    inputTokens: input === undefined ? undefined : holdsCached ? input - cached! : input,
    cachedInputTokens: cached,
    outputTokens: output,
    ...(cost === undefined ? {} : { costUsd: cost }),
    raw: { source: "prompt_result_meta", usage, inputHoldsCached: holdsCached, ...(model ? { model } : {}) },
  };
}

/** CH-4: one long-lived `grok agent <flags> stdio` process speaking ACP, one session, one `session/prompt` per message. */
export class GrokChannel extends AcpChannel {
  constructor(options: GrokChannelOptions) {
    super(options, { cli: "grok", fixtureVersion: GROK_FIXTURE_VERSION, resumeMethod: "session/load" });
  }

  protected args(): string[] {
    return grokArgs(this.options);
  }

  protected sessionMeta(): Frame {
    // CH-4: the instructions go in `_meta.rules`, beside grok's own prompt.
    return { rules: this.options.instructions };
  }

  protected canResume(init: Frame): boolean {
    return object(init.agentCapabilities)?.loadSession === true;
  }

  protected turnUsage(answer: Frame): TurnUsage | undefined {
    return grokTurnUsage(answer._meta, this.model);
  }

  /** The soldier's model, through the session's own `model` config option where grok lists one; a refusal is said, not fatal. */
  protected async afterSession(answer: Frame): Promise<void> {
    const options = Array.isArray(answer.configOptions) ? answer.configOptions.map(object) : [];
    const option = options.find((entry) => entry?.id === "model");
    const current = string(option?.currentValue) ?? string(object(answer.models)?.currentModelId);
    this.model = current;
    if (!this.options.model || current === this.options.model) return;
    if (!option) { this.emit("raw", { type: "model_unavailable", requested: this.options.model, running: current ?? null, reason: "grok lists no model option for the session" }); return; }
    try {
      await this.request("session/set_config_option", { sessionId: this.sessionId, configId: "model", value: this.options.model });
      this.emit("raw", { type: "model_changed", from: current, to: this.options.model });
      this.model = this.options.model;
    } catch (error) {
      this.emit("error", { kind: "other", message: `grok runs model ${current ?? "(unknown)"}, and refused ${this.options.model}: ${error instanceof Error ? error.message : String(error)}` } satisfies NativeError);
    }
  }
}
