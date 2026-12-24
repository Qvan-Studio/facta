import { redactAssignments, redactNarrowAssignments } from "./redact-assignment.ts";
import { marker, SECRET_PATTERNS, type SecretKind } from "./redact-patterns.ts";

export { endsInSecretKey } from "./redact-assignment.ts";
export { REDACTION_PREFIX, type SecretKind } from "./redact-patterns.ts";

export interface Redaction {
  readonly kind: SecretKind;
  readonly count: number;
}

export interface RedactResult {
  readonly text: string;
  readonly redactions: readonly Redaction[];
}

// Marker strings are built by concatenation so this file never contains a literal key header.
const BEGIN = "-----" + "BEGIN ";
const END = "-----" + "END ";
const KEY_SUFFIX = "PRIVATE KEY" + "-----";
const MAX_HEADER_CHARS = 40; // between "BEGIN " and the key suffix, same line

/** Index just past a valid marker (`prefix` + short header + key suffix) starting at `at`, or -1. */
function markerEnd(text: string, at: number, prefix: string): number {
  const headerStart = at + prefix.length;
  const window = text.slice(headerStart, headerStart + MAX_HEADER_CHARS + KEY_SUFFIX.length);
  const suffixAt = window.indexOf(KEY_SUFFIX);
  if (suffixAt < 0 || suffixAt > MAX_HEADER_CHARS || window.slice(0, suffixAt).includes("\n")) return -1;
  return headerStart + suffixAt + KEY_SUFFIX.length;
}

/**
 * Replaces PEM private key blocks, BEGIN marker through END marker. A BEGIN with no END is
 * replaced to the end of the text: a truncated key is still a secret. An indexOf scanner, not a
 * lazy regex, because a lazy `[\s\S]*?` over many unmatched BEGIN markers is quadratic. Each BEGIN
 * costs O(1) to validate and a valid one consumes everything up to its END, so the scan is linear.
 */
function scanPrivateKeys(text: string): { readonly text: string; readonly count: number } {
  const parts: string[] = [];
  let pos = 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const begin = text.indexOf(BEGIN, from);
    if (begin < 0) break;
    if (markerEnd(text, begin, BEGIN) < 0) {
      from = begin + BEGIN.length;
      continue;
    }
    let blockEnd = text.length;
    for (let end = text.indexOf(END, begin + BEGIN.length); end >= 0; end = text.indexOf(END, end + END.length)) {
      const endMarkerEnd = markerEnd(text, end, END);
      if (endMarkerEnd >= 0) {
        blockEnd = endMarkerEnd;
        break;
      }
    }
    parts.push(text.slice(pos, begin), marker("private_key"));
    pos = blockEnd;
    from = blockEnd;
    count += 1;
  }
  if (count === 0) return { text, count };
  parts.push(text.slice(pos));
  return { text: parts.join(""), count };
}

type Bump = (kind: SecretKind, by?: number) => void;

/** Private keys and the pattern table: everything but the assignment rule. */
function redactShapes(text: string, bump: Bump): string {
  const keys = scanPrivateKeys(text);
  if (keys.count > 0) bump("private_key", keys.count);

  let current = keys.text;
  for (const rule of SECRET_PATTERNS) {
    current = current.replace(rule.regex, (match: string, ...args: unknown[]) => {
      const groups = args.slice(0, -2) as string[]; // trailing args are the offset and the input
      const replacement = rule.rewrite(match, groups);
      if (replacement === null) return match;
      bump(rule.kind);
      return replacement;
    });
  }
  return current;
}

const assignmentMarkers = (text: string): number => text.split(marker("assignment")).length - 1;

/**
 * Replaces credentials with `[REDACTED:<kind>]` and reports how many of each kind. Best effort,
 * not a guarantee: the patterns cover well-known credential shapes, not every secret, and they
 * prefer over-redaction (a false positive costs a word, a false negative leaks to every device).
 * `redactions` never contains secret text. Idempotent: a second pass changes nothing.
 * Every write path calls this before an op exists (docs/design.md, "Op model").
 */
export function redactSecrets(text: string): RedactResult {
  const counts = new Map<SecretKind, number>();
  const bump: Bump = (kind, by = 1) => void counts.set(kind, (counts.get(kind) ?? 0) + by);

  const shaped = redactShapes(text, bump);
  const redacted = redactAssignments(shaped);
  // Counted in the result: a wide value can take in one the narrow rule had already replaced.
  const assignments = assignmentMarkers(redacted) - assignmentMarkers(shaped);
  if (assignments > 0) bump("assignment", assignments);

  const redactions = [...counts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return { text: redacted, redactions };
}

/** The pass for text whose lines are still to be joined: it must be followed by redactSecrets. */
export const redactBeforeJoin = (text: string): string => redactNarrowAssignments(redactShapes(text, () => {}));
