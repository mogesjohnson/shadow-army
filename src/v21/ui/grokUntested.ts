// grok has no subscription to test with (owner, 2026-12-10): it is built and tested against fakes only.
// One label and one helper; delete this file and its three callers once grok has had a live run.
export const GROK_UNTESTED = "grok: untested";

/** The label for a soldier whose CLI is grok, else an empty string. */
export const untested = (cli: string | undefined): string => (cli === "grok" ? GROK_UNTESTED : "");
