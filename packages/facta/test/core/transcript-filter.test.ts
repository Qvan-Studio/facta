import { describe, expect, it } from "vitest";
import {
  filterTranscript,
  HARNESS_TEXT_PREFIXES,
  INTERACTIVE_ENTRYPOINTS,
  stripSystemReminders,
  type DropReason,
} from "../../src/core/transcript-filter.ts";
import {
  assistantRecord,
  line,
  textBlock,
  thinkingBlock,
  toolResultBlock,
  toolUseBlock,
  userRecord,
} from "./fixtures/transcript-records.ts";

const REASONS: readonly DropReason[] = [
  "invalid_json", "schema", "non_message_record", "sidechain", "meta", "compact_summary", "api_error",
  "non_interactive", "tool_result", "not_human_origin", "harness_text", "non_text_block", "empty",
];

const PROMPT = "Use pnpm in this repo";

function onlyDrop(lines: readonly string[], reason: DropReason): void {
  const result = filterTranscript(lines);
  expect(result.entries).toEqual([]);
  expect(result.dropped[reason]).toBe(1);
  const total = Object.values(result.dropped).reduce((a, b) => a + b, 0);
  expect(total).toBe(1);
}

describe("filterTranscript: kept records", () => {
  it("keeps a user prompt string", () => {
    const rec = userRecord(PROMPT);
    const result = filterTranscript([line(rec)]);
    expect(result.entries).toEqual([
      { role: "user", text: PROMPT, uuid: rec["uuid"], timestamp: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(result.sessionId).toBe("session-1");
    expect(result.cwd).toBe("/work/example");
  });

  it("keeps a user prompt given as text blocks", () => {
    const result = filterTranscript([line(userRecord([textBlock("one"), textBlock("two")]))]);
    expect(result.entries.map((e) => e.text)).toEqual(["one\n\ntwo"]);
  });

  it("keeps only the text of an assistant record mixing thinking, text and tool_use", () => {
    const rec = assistantRecord([thinkingBlock(), textBlock("Plan: use pnpm."), toolUseBlock()]);
    const result = filterTranscript([line(rec)]);
    expect(result.entries.map((e) => e.text)).toEqual(["Plan: use pnpm."]);
    expect(result.dropped.non_text_block).toBe(2);
  });

  it("drops a redacted_thinking block", () => {
    const result = filterTranscript([line(assistantRecord([{ type: "redacted_thinking", data: "x" }, textBlock("ok")]))]);
    expect(result.entries.map((e) => e.text)).toEqual(["ok"]);
    expect(result.dropped.non_text_block).toBe(1);
  });

  it("removes system-reminder segments from the middle of a prompt", () => {
    const text = `Before <system-reminder>injected rules</system-reminder> after`;
    const result = filterTranscript([line(userRecord(text))]);
    expect(result.entries.map((e) => e.text)).toEqual(["Before  after"]);
  });

  it("keeps records with unknown extra fields", () => {
    const rec = userRecord(PROMPT, { futureField: { nested: [1, 2] }, version: "9.9.9" });
    const result = filterTranscript([line(rec)]);
    expect(result.entries).toHaveLength(1);
  });

  it("preserves file order across roles", () => {
    const result = filterTranscript([
      line(userRecord("first")),
      line(assistantRecord([textBlock("second")])),
      line(userRecord("third")),
    ]);
    expect(result.entries.map((e) => e.text)).toEqual(["first", "second", "third"]);
    expect(result.entries.map((e) => e.role)).toEqual(["user", "assistant", "user"]);
  });

  it("ignores blank lines without counting them", () => {
    const result = filterTranscript(["", "   ", line(userRecord(PROMPT)), ""]);
    expect(result.entries).toHaveLength(1);
    expect(Object.values(result.dropped).every((n) => n === 0)).toBe(true);
  });

  it("reports every drop reason key, 0 when none", () => {
    const result = filterTranscript([]);
    expect(Object.keys(result.dropped).sort()).toEqual([...REASONS].sort());
    expect(result.sessionId).toBeNull();
    expect(result.cwd).toBeNull();
  });

  it("takes sessionId and cwd from the first kept record that has them", () => {
    const first = userRecord(PROMPT, { sessionId: "s-a", cwd: "/a" });
    const second = userRecord("again", { sessionId: "s-b", cwd: "/b" });
    const result = filterTranscript([line(first), line(second)]);
    expect([result.sessionId, result.cwd]).toEqual(["s-a", "/a"]);
  });

  it("takes sessionId and cwd only from kept records", () => {
    const dropped = userRecord(PROMPT, { sessionId: "s-x", cwd: "/x", isSidechain: true });
    const result = filterTranscript([line(dropped), line(userRecord("kept"))]);
    expect(result.sessionId).toBe("session-1");
  });

  it("accepts an iterable, not only an array", () => {
    function* gen(): Generator<string> {
      yield line(userRecord(PROMPT));
    }
    expect(filterTranscript(gen()).entries).toHaveLength(1);
  });
});

describe("filterTranscript: one drop reason per case", () => {
  it("invalid_json", () => onlyDrop(["{not json"], "invalid_json"));
  it("invalid_json for a truncated line", () => onlyDrop([line(userRecord(PROMPT)).slice(0, 30)], "invalid_json"));
  it("schema for JSON that is not an object", () => onlyDrop(["[1,2]"], "schema"));
  it("schema for an object without a type", () => onlyDrop(['{"a":1}'], "schema"));
  it("schema for isSidechain of the wrong type", () =>
    onlyDrop([line(userRecord(PROMPT, { isSidechain: "yes" }))], "schema"));
  it("schema for a message role that does not match the type", () =>
    onlyDrop([line({ ...userRecord(PROMPT), message: { role: "assistant", content: PROMPT } })], "schema"));
  it("schema for content that is neither string nor array", () => onlyDrop([line(userRecord(42))], "schema"));
  it.each(["system", "summary", "attachment", "file-history-snapshot"])("non_message_record for type %s", (type) =>
    onlyDrop([line({ type, anything: true })], "non_message_record"),
  );
  it("a non-message record with a broken shape does not count as schema", () =>
    onlyDrop([line({ type: "system", isSidechain: "nope" })], "non_message_record"));
  it("sidechain", () => onlyDrop([line(userRecord(PROMPT, { isSidechain: true }))], "sidechain"));
  it("meta", () => onlyDrop([line(userRecord(PROMPT, { isMeta: true }))], "meta"));
  it("compact_summary", () => onlyDrop([line(userRecord(PROMPT, { isCompactSummary: true }))], "compact_summary"));
  it("api_error", () =>
    onlyDrop([line(assistantRecord([textBlock("API Error: 500")], { isApiErrorMessage: true }))], "api_error"));
  it.each(["sdk-cli", "sdk-ts", "sdk-py", "remote_desktop", "remote_mobile", "unknown-thing"])(
    "non_interactive for entrypoint %s",
    (entrypoint) => onlyDrop([line(userRecord(PROMPT, { entrypoint }))], "non_interactive"),
  );
  it("non_interactive when the entrypoint is missing", () => {
    const { entrypoint: _drop, ...rest } = userRecord(PROMPT);
    onlyDrop([line(rest)], "non_interactive");
  });
  it("tool_result for a toolUseResult field", () =>
    onlyDrop([line(userRecord(PROMPT, { toolUseResult: { stdout: "x" } }))], "tool_result"));
  it("tool_result for a null toolUseResult", () =>
    onlyDrop([line(userRecord(PROMPT, { toolUseResult: null }))], "tool_result"));
  it("tool_result for a tool_result block, even next to text", () =>
    onlyDrop([line(userRecord([toolResultBlock(), textBlock(PROMPT)]))], "tool_result"));
  it("not_human_origin", () =>
    onlyDrop([line(userRecord(PROMPT, { origin: { kind: "task-notification" } }))], "not_human_origin"));
  it("keeps a record whose origin kind is human", () => {
    expect(filterTranscript([line(userRecord(PROMPT, { origin: { kind: "human" } }))]).entries).toHaveLength(1);
  });
  it.each(HARNESS_TEXT_PREFIXES)("harness_text for a prompt starting with %s", (prefix) =>
    onlyDrop([line(userRecord(`${prefix}rest`))], "harness_text"),
  );
  it("harness_text after leading whitespace", () => onlyDrop([line(userRecord("  \n<command-name>/x"))], "harness_text"));
  it("keeps harness-looking text from the assistant", () => {
    expect(filterTranscript([line(assistantRecord([textBlock("<command-name>/x")]))]).entries).toHaveLength(1);
  });
  it("non_text_block and empty for an assistant record of only tool_use", () => {
    const result = filterTranscript([line(assistantRecord([toolUseBlock()]))]);
    expect(result.dropped.non_text_block).toBe(1);
    expect(result.dropped.empty).toBe(1);
  });
  it("empty for a blank prompt", () => onlyDrop([line(userRecord("   "))], "empty"));
  it("empty for a prompt that is only a system reminder", () =>
    onlyDrop([line(userRecord("<system-reminder>x</system-reminder>"))], "empty"));
  it("empty for a record without a message", () => {
    const { message: _drop, ...rest } = userRecord(PROMPT);
    onlyDrop([line(rest)], "empty");
  });
});

describe("INTERACTIVE_ENTRYPOINTS", () => {
  it("is the documented interactive allowlist", () => {
    expect([...INTERACTIVE_ENTRYPOINTS]).toEqual(["cli", "claude-vscode", "claude-desktop"]);
  });
});

describe("stripSystemReminders", () => {
  it("removes every segment", () => {
    expect(stripSystemReminders("a<system-reminder>1</system-reminder>b<system-reminder>2</system-reminder>c")).toBe("abc");
  });
  it("removes an unclosed segment through the end of the text", () => {
    expect(stripSystemReminders("keep <system-reminder>never closed")).toBe("keep ");
  });
  it("returns text without segments unchanged", () => {
    expect(stripSystemReminders("plain text")).toBe("plain text");
  });
  it("is linear on many unclosed openers", () => {
    const start = performance.now();
    stripSystemReminders("<system-reminder>".repeat(10_000));
    expect(performance.now() - start).toBeLessThan(250);
  });
});
