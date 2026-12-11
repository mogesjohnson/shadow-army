import type { ChannelOptions, NativeError, TurnUsage } from "./channel.js";
import { AcpChannel, acpNativeError, number, object, string, type AcpChannelOptions, type Frame } from "./acp.js";
import { redact } from "./logs.js";

/** CH-8: the agy version this adapter's frames were read from (spike S6 part 3, `agy acp`; test/fixtures/agy). */
export const AGY_FIXTURE_VERSION = "1.5.23";
/** CH-6: how agy words a tool call its pre-tool hook refused (a `failed` update, not a permission request). */
const HOOK_DENIAL = /^tool call denied\b/i;

/** CH-9: `resumeSessionId` reopens the session with `session/resume`, which does not replay the history. */
export type AgyChannelOptions = AcpChannelOptions;

/** CH-5, CH-7: `agy acp`; `--dangerously-skip-permissions` only at the owner's `full` (an `acp` flag in agy 1.5.23's `agy acp --help`; not run live). */
export function agyArgs(options: Pick<ChannelOptions, "autonomy" | "command">): string[] {
  return [...(options.command?.args ?? []), "acp", ...(options.autonomy === "full" ? ["--dangerously-skip-permissions"] : [])];
}

/** CH-5: the `session/set_mode` mode for each autonomy level; at `full` the command-line flag decides, so none is set. */
export function agyMode(autonomy: ChannelOptions["autonomy"]): string | undefined {
  if (autonomy === "full") return undefined;
  return autonomy === "auto" ? "auto" : "default";
}

/** CH-8: classify an agy JSON-RPC error; the vendor's message is kept word for word. */
export function agyNativeError(error: unknown): NativeError {
  return acpNativeError("agy", error);
}

/**
 * Section 5.1, CH-5: a turn's figures from its `session/prompt` answer's `usage`, for that turn alone. agy's `inputTokens`
 * leaves out cached input, read or written (ACP's `totalTokens` sums every kind), and `outputTokens` holds `thoughtTokens`, so
 * nothing is counted twice. Not tested: a recorded answer with a non-zero `cachedWriteTokens`. The raw figures also carry
 * the meter's names (`cacheReadTokens`, `cacheWriteTokens`). An answer with no usage, as when a second prompt closes a turn
 * early, is "not reported", never a turn that cost nothing.
 */
export function agyTurnUsage(answer: unknown, model?: string): TurnUsage | undefined {
  const usage = object(object(answer)?.usage);
  if (!usage) return undefined;
  const input = number(usage.inputTokens), read = number(usage.cachedReadTokens), write = number(usage.cachedWriteTokens), output = number(usage.outputTokens);
  if (input === undefined && output === undefined) return undefined;
  return {
    inputTokens: input,
    cachedInputTokens: read,
    cacheCreationInputTokens: write,
    outputTokens: output,
    raw: { source: "prompt_result_usage", usage, cacheReadTokens: read, cacheWriteTokens: write, ...(model ? { model } : {}) },
  };
}

/** CH-5: one long-lived `agy acp` process, one session, one `session/prompt` per message. agy writes whatever its mode (ARM-9). */
export class AgyChannel extends AcpChannel {
  constructor(options: AgyChannelOptions) {
    super(options, { cli: "agy", fixtureVersion: AGY_FIXTURE_VERSION, resumeMethod: "session/resume" });
  }

  protected args(): string[] {
    return agyArgs(this.options);
  }

  protected sessionMeta(): Frame {
    // CH-5: appended to agy's own system prompt, replacing nothing (CH-7). Sent on a resume too: not tested whether it must be.
    return { antigravity: { systemPrompt: { append: this.options.instructions } } };
  }

  protected canResume(init: Frame): boolean {
    return object(object(init.agentCapabilities)?.sessionCapabilities)?.resume !== undefined;
  }

  protected turnUsage(answer: Frame): TurnUsage | undefined {
    return agyTurnUsage(answer, this.model);
  }

  /**
   * CH-5: the autonomy's mode on every start and resume, waiting for agy's answer; a mode agy does not list is said and skipped.
   * A refused `session/set_mode` fails the start: the soldier never runs in a mode its autonomy did not choose.
   */
  protected async afterSession(answer: Frame): Promise<void> {
    const models = object(answer.models);
    this.model = string(models?.currentModelId);
    const mode = agyMode(this.options.autonomy);
    if (!mode) return;
    const modes = object(answer.modes);
    const listed = Array.isArray(modes?.availableModes) ? modes.availableModes.map((entry) => string(object(entry)?.id)) : [];
    if (!listed.includes(mode)) {
      // CH-7: the owner sees both modes; agy's read-only rule never rests on its mode (ARM-9).
      this.emit("error", { kind: "other", message: `agy lists no ${mode} mode, so it runs in ${string(modes?.currentModeId) ?? "its own mode"}` } satisfies NativeError);
      return;
    }
    await this.request("session/set_mode", { sessionId: this.sessionId, modeId: mode });
    this.emit("raw", { type: "mode_set", mode });
  }

  /** SES-2: agy opens each turn with `used: 0`, which is not a context size; the last real one is kept. */
  protected contextSize(update: Frame): number | undefined {
    return number(update.used) || undefined;
  }

  /** CH-6: a hook's refusal arrives as a failed tool call; it is shown word for word, redacted, and marked denied. */
  protected toolResult(update: Frame): unknown {
    const output = string(update.rawOutput);
    if (string(update.status) !== "failed" || output === undefined || !HOOK_DENIAL.test(output)) return update;
    return { ...update, denied: { by: "agy hook", message: String(redact(output)) } };
  }
}
