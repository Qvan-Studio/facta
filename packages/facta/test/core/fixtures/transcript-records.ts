/*
 * Made-up Claude Code transcript records, built in code from the field table in the filter's
 * design. Never a copy of a real transcript. A record is a plain object; `line` serialises it.
 */

export type RecordShape = Record<string, unknown>;

const BASE = { sessionId: "session-1", cwd: "/work/example", entrypoint: "cli" } as const;

let counter = 0;
const nextUuid = (): string => `uuid-${(counter += 1)}`;

export function userRecord(content: unknown, extra: RecordShape = {}): RecordShape {
  return {
    type: "user",
    uuid: nextUuid(),
    timestamp: "2026-01-01T00:00:00.000Z",
    ...BASE,
    message: { role: "user", content },
    ...extra,
  };
}

export function assistantRecord(content: unknown, extra: RecordShape = {}): RecordShape {
  return {
    type: "assistant",
    uuid: nextUuid(),
    timestamp: "2026-01-01T00:00:01.000Z",
    ...BASE,
    message: { role: "assistant", content },
    ...extra,
  };
}

export const line = (record: unknown): string => JSON.stringify(record);

export const textBlock = (text: string): RecordShape => ({ type: "text", text });
export const thinkingBlock = (): RecordShape => ({ type: "thinking", thinking: "private reasoning" });
export const toolUseBlock = (): RecordShape => ({ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } });
export const toolResultBlock = (): RecordShape => ({ type: "tool_result", tool_use_id: "t1", content: "file list" });
