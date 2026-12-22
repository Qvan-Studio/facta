import { describe, expect, it } from "vitest";
import { CLAUDE_EVENT_NAME, type HookEvent } from "../../src/hook/events.ts";
import { parseHookInput } from "../../src/hook/input.ts";
import { SAMPLES } from "./samples.ts";

const EVENTS: readonly HookEvent[] = ["session-start", "prompt", "session-end", "stop"];

describe("parseHookInput", () => {
  it.each(EVENTS)("parses a %s sample and keeps unknown fields", (event) => {
    const parsed = parseHookInput(event, JSON.stringify({ ...SAMPLES[event], permission_mode: "default" }));
    expect(parsed).toMatchObject({ session_id: "s-1", hook_event_name: CLAUDE_EVENT_NAME[event], permission_mode: "default" });
  });

  it.each(EVENTS)("rejects another event's name for %s", (event) => {
    const other = event === "prompt" ? "Stop" : "UserPromptSubmit";
    expect(parseHookInput(event, JSON.stringify({ ...SAMPLES[event], hook_event_name: other }))).toBeNull();
  });

  it("rejects text that is not JSON, a missing field and an empty session id", () => {
    expect(parseHookInput("prompt", "not json")).toBeNull();
    const { prompt: _dropped, ...rest } = SAMPLES.prompt;
    expect(parseHookInput("prompt", JSON.stringify(rest))).toBeNull();
    expect(parseHookInput("prompt", JSON.stringify({ ...SAMPLES.prompt, session_id: "" }))).toBeNull();
  });
});
