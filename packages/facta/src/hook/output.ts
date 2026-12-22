import { CLAUDE_EVENT_NAME, type HookEvent } from "./events.ts";

/** The one JSON object a hook may print to add context. */
export function contextOutput(event: HookEvent, additionalContext: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: CLAUDE_EVENT_NAME[event], additionalContext } });
}
