import type { HookEvent } from "../../src/hook/events.ts";

const COMMON = {
  session_id: "s-1",
  transcript_path: "/home/dev/.claude/projects/p/s-1.jsonl",
  cwd: "/home/dev/widgets",
};

/** Made-up stdin of each event, shaped like Claude Code's. */
export const SAMPLES: Readonly<Record<HookEvent, Record<string, unknown>>> = {
  "session-start": { ...COMMON, hook_event_name: "SessionStart", source: "startup" },
  prompt: { ...COMMON, hook_event_name: "UserPromptSubmit", prompt: "how do we run the tests" },
  "session-end": { ...COMMON, hook_event_name: "SessionEnd", reason: "other" },
  stop: { ...COMMON, hook_event_name: "Stop", stop_hook_active: false },
};
