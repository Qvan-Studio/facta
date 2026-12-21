/*
 * Argument checks and opaque paging cursors, with the same limits and the same error type as the
 * in-memory adapter (a bad argument is a RangeError). A cursor is base64url of a JSON array of
 * strings: the order key of the last row returned.
 */

export const HEADS_LIMIT = { min: 1, max: 200 } as const;
export const CURSOR_PAGE_LIMIT = { min: 1, max: 500 } as const;
export const K_LIMIT = { min: 1, max: 200 } as const;

export function requireInRange(name: string, value: number, range: { min: number; max: number }): void {
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new RangeError(`${name} must be an integer in ${range.min}..${range.max}, got ${value}`);
  }
}

export function requirePositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer, got ${value}`);
}

export function encodeCursor(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string, length: number): readonly string[] {
  const malformed = (): never => {
    throw new RangeError("malformed cursor");
  };
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return malformed();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return malformed();
  }
  if (!Array.isArray(parsed) || parsed.length !== length || !parsed.every((p) => typeof p === "string")) {
    return malformed();
  }
  return parsed as string[];
}

/** `limit + 1` rows were read: the first `limit` are the page, an extra row means there is more. */
export function trimPage<T>(rows: readonly T[], limit: number): { readonly items: T[]; readonly hasMore: boolean } {
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}
