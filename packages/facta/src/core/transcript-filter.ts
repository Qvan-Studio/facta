import { TextBlockSchema, RecordHeadSchema, TranscriptRecordSchema, type TranscriptRecord } from "./transcript-schema.ts";

/*
 * Reduces a Claude Code JSONL transcript to the only text extraction may see: user prompts and
 * assistant prose (docs/design.md, "Constraints"). Tool calls, tool results, thinking, meta,
 * sidechain and non-interactive records are dropped, because tool output is where injected text
 * lives. Pure: takes lines, not a path. Does not redact; callers run redactSecrets on each entry.
 */

/** Interactive Claude Code entrypoints. Anything else (sdk-cli, sdk-ts, sdk-py, remote_*,
 *  unknown, missing) is treated as non-interactive and never ingested. Extend only with a
 *  fixture proving the new value is an interactive session. */
export const INTERACTIVE_ENTRYPOINTS: readonly string[] = ["cli", "claude-vscode", "claude-desktop"];

/** User text that the harness generated, not the person. A kept prompt must not start with these. */
export const HARNESS_TEXT_PREFIXES: readonly string[] = [
  "<command-name>", "<command-message>", "<command-args>", "<local-command-stdout>",
  "<local-command-stderr>", "<bash-input>", "<bash-stdout>", "<bash-stderr>",
  "<task-notification>", "<user-prompt-submit-hook>",
];

export type DropReason =
  | "invalid_json" | "schema" | "non_message_record" | "sidechain" | "meta" | "compact_summary"
  | "api_error" | "non_interactive" | "tool_result" | "not_human_origin" | "harness_text"
  | "non_text_block" | "empty";

const DROP_REASONS: readonly DropReason[] = [
  "invalid_json", "schema", "non_message_record", "sidechain", "meta", "compact_summary",
  "api_error", "non_interactive", "tool_result", "not_human_origin", "harness_text",
  "non_text_block", "empty",
];

export interface TranscriptEntry {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly uuid: string | null;
  readonly timestamp: string | null;
}

export interface TranscriptFilterResult {
  readonly entries: readonly TranscriptEntry[];
  readonly dropped: Readonly<Record<DropReason, number>>; // every reason present, 0 when none
  readonly sessionId: string | null; // first non-null seen on a kept record
  readonly cwd: string | null; // first non-null seen on a kept record
}

const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";

/**
 * Removes every <system-reminder>…</system-reminder> segment with an indexOf loop (no regex). An
 * opener with no closer removes the rest of the text: unterminated harness text is not prose.
 */
export function stripSystemReminders(text: string): string {
  const parts: string[] = [];
  let pos = 0;
  for (;;) {
    const open = text.indexOf(REMINDER_OPEN, pos);
    if (open < 0) break;
    parts.push(text.slice(pos, open));
    const close = text.indexOf(REMINDER_CLOSE, open + REMINDER_OPEN.length);
    if (close < 0) return parts.join("");
    pos = close + REMINDER_CLOSE.length;
  }
  parts.push(text.slice(pos));
  return parts.join("");
}

interface LineOutcome {
  readonly entry: TranscriptEntry | null;
  readonly drops: readonly DropReason[];
  readonly sessionId: string | null;
  readonly cwd: string | null;
}

const dropped = (...drops: DropReason[]): LineOutcome => ({ entry: null, drops, sessionId: null, cwd: null });

function parseJson(line: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(line) as unknown };
  } catch {
    return { ok: false };
  }
}

/** The first record-level reason to drop, in the order the design lists them, or null. */
function recordDropReason(rec: TranscriptRecord): DropReason | null {
  if (rec.isSidechain === true) return "sidechain";
  if (rec.isMeta === true) return "meta";
  if (rec.isCompactSummary === true) return "compact_summary";
  if (rec.isApiErrorMessage === true) return "api_error";
  if (rec.entrypoint === undefined || !INTERACTIVE_ENTRYPOINTS.includes(rec.entrypoint)) return "non_interactive";
  if (rec.toolUseResult !== undefined) return "tool_result";
  if (rec.origin !== undefined && rec.origin.kind !== "human") return "not_human_origin";
  return null;
}

interface Extracted {
  readonly text: string;
  readonly drops: readonly DropReason[];
  readonly isToolResult: boolean;
}

/** Keeps text blocks (or a string content); counts every other block as dropped. */
function extractText(content: string | readonly { readonly type: string }[]): Extracted {
  if (typeof content === "string") return { text: content, drops: [], isToolResult: false };
  const texts: string[] = [];
  const drops: DropReason[] = [];
  for (const block of content) {
    if (block.type === "tool_result") return { text: "", drops: [], isToolResult: true };
    const text = block.type === "text" ? TextBlockSchema.safeParse(block) : null;
    if (text?.success === true) texts.push(text.data.text);
    else drops.push(text === null ? "non_text_block" : "schema");
  }
  return { text: texts.join("\n\n"), drops, isToolResult: false };
}

function processRecord(rec: TranscriptRecord): LineOutcome {
  const reason = recordDropReason(rec);
  if (reason !== null) return dropped(reason);
  if (rec.message === undefined) return dropped("empty");
  const role = rec.message.role;
  if (role !== rec.type) return dropped("schema");

  const extracted = extractText(rec.message.content);
  if (extracted.isToolResult) return dropped("tool_result");
  const text = stripSystemReminders(extracted.text).trim();
  if (text === "") return dropped(...extracted.drops, "empty");
  if (role === "user" && HARNESS_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    return dropped(...extracted.drops, "harness_text");
  }
  return {
    entry: { role, text, uuid: rec.uuid ?? null, timestamp: rec.timestamp ?? null },
    drops: extracted.drops,
    sessionId: rec.sessionId ?? null,
    cwd: rec.cwd ?? null,
  };
}

function processLine(line: string): LineOutcome {
  const parsed = parseJson(line);
  if (!parsed.ok) return dropped("invalid_json");
  const head = RecordHeadSchema.safeParse(parsed.value);
  if (!head.success) return dropped("schema");
  if (head.data.type !== "user" && head.data.type !== "assistant") return dropped("non_message_record");
  const full = TranscriptRecordSchema.safeParse(parsed.value);
  return full.success ? processRecord(full.data) : dropped("schema");
}

/**
 * Keeps user prompt text and assistant `text` blocks in file order and counts every dropped
 * record or block by reason. One bad line never aborts the file. Blank lines are ignored.
 */
export function filterTranscript(lines: Iterable<string>): TranscriptFilterResult {
  const entries: TranscriptEntry[] = [];
  const counts = Object.fromEntries(DROP_REASONS.map((r) => [r, 0])) as Record<DropReason, number>;
  let sessionId: string | null = null;
  let cwd: string | null = null;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const outcome = processLine(line);
    for (const reason of outcome.drops) counts[reason] += 1;
    if (outcome.entry === null) continue;
    entries.push(outcome.entry);
    sessionId ??= outcome.sessionId;
    cwd ??= outcome.cwd;
  }
  return { entries, dropped: counts, sessionId, cwd };
}
