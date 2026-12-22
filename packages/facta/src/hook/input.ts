import { z } from "zod";
import { CLAUDE_EVENT_NAME, type HookEvent } from "./events.ts";

/* Claude Code's hook JSON. Loose objects: it adds fields over time. */

const Common = z.looseObject({
  session_id: z.string().min(1).max(128),
  transcript_path: z.string().max(4096),
  cwd: z.string().min(1).max(4096),
  hook_event_name: z.string(),
});

export const SessionStartInput = Common.extend({ source: z.string().max(32) });
export const PromptInput = Common.extend({ prompt: z.string() });
export const SessionEndInput = Common.extend({ reason: z.string().max(64).optional() });
export const StopInput = Common.extend({ stop_hook_active: z.boolean().optional() });

const SCHEMAS = { "session-start": SessionStartInput, prompt: PromptInput, "session-end": SessionEndInput, stop: StopInput } as const;

export type HookInput<E extends HookEvent> = z.infer<(typeof SCHEMAS)[E]>;

/** The parsed input, or null when the text is not this event's JSON. */
export function parseHookInput<E extends HookEvent>(event: E, text: string): HookInput<E> | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = SCHEMAS[event].safeParse(json);
  if (!parsed.success || parsed.data.hook_event_name !== CLAUDE_EVENT_NAME[event]) return null;
  return parsed.data as HookInput<E>;
}
