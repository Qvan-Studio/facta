const TOKEN = /[\p{L}\p{N}]+/gu;
const MAX_TOKENS = 32;

/**
 * An FTS5 MATCH expression for plain words: the distinct lowercased tokens (first 32), each in
 * double quotes, joined with OR. null when the text holds no token. Raw text never reaches MATCH:
 * `"`, `-`, `NEAR`, `*`, `:` and `^` are FTS5 syntax. A token holds only letters and digits, so
 * quoting it needs no escaping.
 */
export function toFtsMatch(text: string): string | null {
  const tokens = [...new Set(text.toLowerCase().match(TOKEN) ?? [])].slice(0, MAX_TOKENS);
  return tokens.length === 0 ? null : tokens.map((token) => `"${token}"`).join(" OR ");
}
