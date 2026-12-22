export { PROMPT_SEND_MAX_CHARS } from "../ipc/hook-api.ts";

export type HookEvent = "session-start" | "prompt" | "session-end" | "stop";

export const HOOK_EVENTS: readonly HookEvent[] = ["session-start", "prompt", "session-end", "stop"];

/** Measured from process start. */
export const HOOK_BUDGET_MS: Readonly<Record<HookEvent, number>> = {
  "session-start": 1_500,
  prompt: 1_000,
  "session-end": 1_000,
  stop: 1_000,
};

export const CLAUDE_EVENT_NAME: Readonly<Record<HookEvent, string>> = {
  "session-start": "SessionStart",
  prompt: "UserPromptSubmit",
  "session-end": "SessionEnd",
  stop: "Stop",
};

export const MAX_STDIN_BYTES = 1_048_576;
