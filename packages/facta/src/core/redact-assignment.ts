import { marker } from "./redact-patterns.ts";

/*
 * The assignment rule, `key<sep>value`, for secret-named keys only. It runs after the pattern
 * table (core/redact-patterns.ts) and only the value is replaced.
 *
 * The value is matched in a lookahead, so it is not consumed: in `password: token: x` both keys
 * are tried and both values are hidden. After a key, what stands on the same line is always a
 * value, whatever it looks like. Only on a later line can it be a key of its own (see isNestedKey).
 *
 * Linear-time on adversarial input, like the table: every repetition is bounded. A pattern change
 * needs an adversarial case in test/core/redact.redos.test.ts.
 */

// The words that make a key name a secret. Substring match, deliberately broad: a false positive
// costs a word in a memory, a false negative leaks a credential to every device.
const SECRET_WORD = String.raw`(?i:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential)`;
const KEY_CHAR = "[A-Za-z0-9_.-]";

// Key characters never include ':', '=', quotes or spaces, so key and separator cannot trade
// characters while backtracking.
const keyStartingWith = (first: string): string =>
  String.raw`\b(?=${KEY_CHAR}{0,59}?${SECRET_WORD})(${first}${KEY_CHAR}{0,59})`;
// The separator takes an optional closing quote, so `"password": "..."` (JSON) matches, and the
// Markdown emphasis around a key (`**Password:** value`). After it comes either spaces and at most
// one line break with its indentation, or a few blank lines when the value is quoted or alone on
// its line: a sentence in a later paragraph is not a value.
const EMPHASIS_AFTER = String.raw`(?:\*{1,2}(?=\s))?`;
const SEPARATOR =
  String.raw`(["']?\*{0,2}\s{0,3}[:=]${EMPHASIS_AFTER}` +
  String.raw`(?:[^\S\r\n]{0,16}(?:\r?\n[^\S\r\n]{0,32})?|\s{0,3}(?=["']|\S{1,512}[^\S\r\n]{0,16}(?![^\r\n]))))`;
// A value is never a marker (idempotence), an environment reference, a placeholder or a mask.
const NOT_A_VALUE = String.raw`(?!\[REDACTED:)(?![$<{*])`;
// A quoted value runs to its closing quote on the same line and may contain spaces and the other
// quote (pass phrases); an unquoted one stops at whitespace.
const QUOTED = String.raw`(["'])${NOT_A_VALUE}((?:(?!\3)[^\n\r\x60]){4,512})\3`;
const UNQUOTED = String.raw`()${NOT_A_VALUE}([^\s"'\x60,;]{4,512})`;
// A value in backticks or Markdown bold. It neither starts nor ends with a space, so the backtick
// that closes `password:` in prose does not open one. Bold text that is a label (`**Note:**`,
// `**Key**:`) is not a value, and bold text holding a marker is left, so a second pass agrees.
const BACKTICKED = String.raw`(\x60)(?!\s)${NOT_A_VALUE}([^\n\r\x60]{4,512})(?<!\s)\x60`;
const BOLD = String.raw`(\*\*)(?!\s)${NOT_A_VALUE}((?:(?!:?\*\*|\[REDACTED:)[^\n\r\x60]){4,512})(?<!\s)\*\*(?!\s{0,64}[:=])`;
// Groups: 1 key, 2 separator, then a pair for each form of value: 3 quote and 4 value when quoted,
// 5 empty and 6 value when bare, 7 and 8 in backticks, 9 and 10 in bold.
const assignment = (firstKeyChar: string, ...values: readonly string[]): RegExp =>
  new RegExp(`${keyStartingWith(firstKeyChar)}${SEPARATOR}(?=${values.join("|")})`, "dg");

/*
 * Two rules, narrow then wide. The wide one also takes a key that starts with an underscore
 * (`_authToken`) and a value in backticks or bold. What it takes in may be a key of its own
 * (`__secret__=-pwd=`) whose value is on a later line, so text whose lines are still to be joined
 * gets the narrow rule only (see core/extraction/sent-text.ts).
 */
const NARROW = assignment("[A-Za-z]", QUOTED, UNQUOTED);
const WIDE = assignment("[A-Za-z_]", QUOTED, UNQUOTED, BACKTICKED, BOLD);

// Sticky: each is tried at one position only. A name that starts with a digit is a value: no
// rule takes it as a key, so nothing else would hide what is there.
const SECRET_NAME = new RegExp(`(?![0-9])${KEY_CHAR}{0,59}?${SECRET_WORD}${KEY_CHAR}{0,59}`, "y");
// `name:`, `name :` or `name =`. A bare `=` only before a quote: `abc= more` is as likely a padded
// base64 value with words after it.
const KEY_SEPARATOR = /(?:[^\S\r\n]{1,16}[:=]\*{0,2}|:\*{0,2}|=(?=["']))/y;
// What a key has as its own value: something the rule would take, or a marker, a reference or a
// mask, which were left there on purpose. A short word is not one.
const VALUE_AHEAD = String.raw`(?=\[REDACTED:|[$<{*]|["'][^"'\r\n]{4}|[^\s"'\x60,;]{4})`;
const VALUE_ON_SAME_LINE = new RegExp(String.raw`(?:[^\S\r\n]{1,16}|(?=["']))${VALUE_AHEAD}`, "y");
const VALUE_BELOW = new RegExp(String.raw`[^\S\r\n]{0,16}\r?\n([^\S\r\n]{1,32})${VALUE_AHEAD}`, "y");

function matchAt(regex: RegExp, text: string, at: number): RegExpExecArray | null {
  regex.lastIndex = at;
  return regex.exec(text);
}

/** The indentation of the line the value is on, or null when it shares the separator's line. */
function indentBelowSeparator(separator: string): string | null {
  const afterSign = separator.slice(separator.search(/[:=]/));
  const lineBreak = afterSign.lastIndexOf("\n");
  return lineBreak < 0 ? null : afterSign.slice(lineBreak + 1);
}

/**
 * Whether the candidate at `at`, on a line below its key, is a key itself, as `password:` is
 * under `secrets:`. It must have its own value after it, or indented further below it. Anything
 * less certain is treated as a value and redacted.
 */
function isNestedKey(text: string, at: number, quote: string, indent: string): boolean {
  const name = matchAt(SECRET_NAME, text, at);
  if (name === null) return false;
  const nameEnd = at + name[0].length;
  // A quoted key closes its quote right after the name.
  if (!text.startsWith(quote, nameEnd)) return false;
  const separator = matchAt(KEY_SEPARATOR, text, nameEnd + quote.length);
  if (separator === null) return false;
  const end = separator.index + separator[0].length;
  if (matchAt(VALUE_ON_SAME_LINE, text, end) !== null) return true;
  const below = matchAt(VALUE_BELOW, text, end)?.[1];
  return below !== undefined && below.length > indent.length && below.startsWith(indent);
}

type Span = readonly [start: number, end: number];

/** Where the values are, in order, overlapping ones joined. */
function valueSpans(text: string, rule: RegExp): readonly Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(rule)) {
    const span = match.indices?.[4] ?? match.indices?.[6] ?? match.indices?.[8] ?? match.indices?.[10];
    if (span === undefined) continue;
    const indent = indentBelowSeparator(match[2] ?? "");
    if (indent !== null && isNestedKey(text, span[0], match[3] ?? match[7] ?? match[9] ?? "", indent)) continue;
    const last = spans.at(-1);
    if (last !== undefined && span[0] < last[1]) spans[spans.length - 1] = [last[0], Math.max(last[1], span[1])];
    else spans.push(span);
  }
  return spans;
}

function replaceValues(text: string, rule: RegExp): string {
  const spans = valueSpans(text, rule);
  if (spans.length === 0) return text;
  const parts = spans.map(([start], i) => text.slice(spans[i - 1]?.[1] ?? 0, start) + marker("assignment"));
  return parts.join("") + text.slice(spans.at(-1)?.[1] ?? 0);
}

export const redactNarrowAssignments = (text: string): string => replaceValues(text, NARROW);

export const redactAssignments = (text: string): string => replaceValues(redactNarrowAssignments(text), WIDE);

// A secret-named key and separator with nothing after them but spaces and Markdown emphasis.
const KEY_AT_END = new RegExp(
  String.raw`${SECRET_WORD}${KEY_CHAR}{0,59}["']?\*{0,2}\s{0,3}[:=][\s*\x60]{0,8}$`,
);
const KEY_AT_END_WINDOW = 160; // longer than the longest match, so the test stays constant time

export const endsInSecretKey = (text: string): boolean => KEY_AT_END.test(text.slice(-KEY_AT_END_WINDOW));
