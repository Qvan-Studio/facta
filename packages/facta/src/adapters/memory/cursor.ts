import { compareOrderKey, type OrderKeyed } from "../../core/op/order.ts";
import type { MemoryRecord } from "../../core/ports/index.ts";

/** Opaque paging cursors: base64url of a JSON array of strings (the last key returned). */

export const SINCE_LIMIT = { min: 1, max: 1000 } as const;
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

/** Keyset page over items sorted by `keyOf` ascending: items after the cursor, at most `limit`. */
export function keysetPage<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  cursor: string | null,
  limit: number,
): { readonly items: readonly T[]; readonly cursor: string | null } {
  const after = cursor === null ? null : (decodeCursor(cursor, 1)[0] ?? "");
  const sorted = [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  const rest = after === null ? sorted : sorted.filter((item) => keyOf(item) > after);
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page, cursor: rest.length > limit && last !== undefined ? encodeCursor([keyOf(last)]) : null };
}

export function rowKey(row: MemoryRecord): OrderKeyed {
  return { hlc: row.hlc, deviceId: row.deviceId, opId: row.id };
}

/** Newest-first page of rows; the cursor is the order key of the last row returned. */
export function newestFirstPage(
  rows: readonly MemoryRecord[],
  cursor: string | undefined,
  limit: number,
): { readonly items: readonly MemoryRecord[]; readonly nextCursor: string | null } {
  const sorted = [...rows].sort((a, b) => compareOrderKey(rowKey(b), rowKey(a)));
  let rest = sorted;
  if (cursor !== undefined) {
    const [hlc = "", deviceId = "", opId = ""] = decodeCursor(cursor, 3);
    rest = sorted.filter((row) => compareOrderKey(rowKey(row), { hlc, deviceId, opId }) < 0);
  }
  const items = rest.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor = rest.length > limit && last !== undefined ? encodeCursor([last.hlc, last.deviceId, last.id]) : null;
  return { items, nextCursor };
}
