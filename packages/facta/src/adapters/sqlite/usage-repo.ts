import type { MemoryId } from "../../core/op/ids.ts";
import type { UsageStats, UsageStore } from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import type { WriteLock } from "./write-lock.ts";

/*
 * Device-local usage, keyed by component root so a remote Revise or Supersede keeps it. Each
 * writer is one statement on the write lock (one short transaction, outside `transact`). Ids are
 * memory ids mapped to their component_root; unknown ids are ignored, and a component is counted
 * once per call even when several ids share it.
 */

interface UsageRow {
  readonly id: string;
  readonly use_count: number;
  readonly last_used_at: number | null;
  readonly last_surfaced_at: number | null;
  readonly last_surfaced_touch_at: number | null;
}

/** The upsert of one timestamp column (and, for `counts`, use_count + 1) for each distinct component of the ids. */
function upsertSql(column: string, counts: boolean): string {
  const countColumn = counts ? ", use_count" : "";
  const countValue = counts ? ", 1" : "";
  const bump = counts ? "use_count = usage.use_count + 1, " : "";
  // Later of existing and `at`: max() of two non-NULL values, so a NULL existing value is replaced first.
  return `INSERT INTO usage (component_root${countColumn}, ${column})
    SELECT DISTINCT component_root${countValue}, ? FROM memories WHERE id IN (SELECT value FROM json_each(?))
    ON CONFLICT (component_root) DO UPDATE SET ${bump}${column} = max(coalesce(usage.${column}, excluded.${column}), excluded.${column})`;
}

function usage(db: SqliteDriver, ids: readonly MemoryId[]): Map<MemoryId, UsageStats> {
  const rows = db
    .prepare(
      `SELECT m.id, coalesce(u.use_count, 0) AS use_count, u.last_used_at, u.last_surfaced_at, u.last_surfaced_touch_at
       FROM memories m LEFT JOIN usage u ON u.component_root = m.component_root
       WHERE m.id IN (SELECT value FROM json_each(?))`,
    )
    .all<UsageRow>(JSON.stringify(ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const result = new Map<MemoryId, UsageStats>();
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) continue;
    result.set(id, {
      useCount: row.use_count,
      lastUsedAt: row.last_used_at,
      lastSurfacedAt: row.last_surfaced_at,
      lastSurfacedTouchAt: row.last_surfaced_touch_at,
    });
  }
  return result;
}

export function createUsageStore(db: SqliteDriver, lock: WriteLock): UsageStore {
  const write = (column: string, counts: boolean) => (ids: readonly MemoryId[], at: number) =>
    lock.run(() => {
      db.prepare(upsertSql(column, counts)).run(at, JSON.stringify(ids));
    });
  return {
    markSurfaced: write("last_surfaced_at", false),
    markSurfacedTouch: write("last_surfaced_touch_at", false),
    recordUsage: write("last_used_at", true),
    usage: async (ids) => usage(db, ids),
  };
}
