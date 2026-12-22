import { HOOK_ROUTES, type PromptRequest, type SessionEndRequest, type SessionStartRequest } from "../ipc/hook-api.ts";
import { PROMPT_SEND_MAX_CHARS, type HookEvent } from "./events.ts";
import { parseHookInput, type HookInput } from "./input.ts";

export interface HookRequest {
  readonly path: string;
  readonly body: SessionStartRequest | PromptRequest | SessionEndRequest;
}

/** At most `max` UTF-16 units, not ending in the first half of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

const session = (input: { session_id: string; cwd: string }) => ({ sessionId: input.session_id, cwd: input.cwd });

function sessionEnd(input: HookInput<"session-end"> | HookInput<"stop">, event: "session-end" | "stop"): HookRequest {
  const reason = "reason" in input && typeof input.reason === "string" ? { reason: input.reason } : {};
  return { path: HOOK_ROUTES.sessionEnd, body: { ...session(input), transcriptPath: input.transcript_path, event, ...reason } };
}

/** The route and body for this event's stdin, or null when stdin is not that event's JSON. */
export function hookRequest(event: HookEvent, stdin: string): HookRequest | null {
  if (event === "session-start") {
    const input = parseHookInput(event, stdin);
    return input && { path: HOOK_ROUTES.sessionStart, body: { ...session(input), source: input.source } };
  }
  if (event === "prompt") {
    const input = parseHookInput(event, stdin);
    return input && { path: HOOK_ROUTES.prompt, body: { ...session(input), prompt: cut(input.prompt, PROMPT_SEND_MAX_CHARS) } };
  }
  const input = parseHookInput(event, stdin);
  return input && sessionEnd(input, event);
}
