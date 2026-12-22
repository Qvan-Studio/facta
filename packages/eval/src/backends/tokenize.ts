const SPLIT = /[^\p{L}\p{N}]+/u;

/**
 * Close to SQLite FTS5's default `unicode61` tokenizer: NFKC, lowercase, split on anything that is
 * not a letter or digit. No stemming and no stopword list.
 */
export function tokenize(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(SPLIT)
    .filter((token) => token.length > 0);
}
