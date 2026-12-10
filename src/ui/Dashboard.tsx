import React from "react";
import { Text } from "ink";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** m:ss, or h:mm:ss past an hour. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export interface Working {
  label: string;
  startedAt: number;
  /** Set when the wait is over; the line then stays on screen with a mark instead of the spinner. */
  done?: "ok" | "error";
}

/** One live line while something is waited on: `sa summon`'s soldier working. */
export function WorkingLine({ work, now, tick }: { work: Working; now: number; tick: number }) {
  const mark =
    work.done === "ok" ? (
      <Text color="green">✓</Text>
    ) : work.done === "error" ? (
      <Text color="red">✗</Text>
    ) : (
      <Text color="cyan">{SPINNER[tick % SPINNER.length]}</Text>
    );
  return (
    <Text wrap="truncate">
      {mark} {work.label}  <Text dimColor>{formatElapsed(now - work.startedAt)}</Text>
    </Text>
  );
}
