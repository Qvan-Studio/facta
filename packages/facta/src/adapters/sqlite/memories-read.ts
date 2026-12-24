import type { HeadFilter, MemoryReads, MemoryRecord, Page, PageRequest, ScopeCount } from "../../core/ports/index.ts";
import { decodeCursor, encodeCursor, HEADS_LIMIT, requireInRange, requirePositiveInt, trimPage } from "./cursor.ts";
import type { SqliteDriver, SqlValue } from "./driver.ts";
import { M_COLUMNS, MEMORY_COLUMNS, rowToRecord, type MemoryRow } from "./rows.ts";

const NEWEST_FIRST = "ORDER BY m.hlc DESC, m.device_id DESC, m.id DESC";

/** `col IN (values)` over a JSON array bound as one parameter; the clause and its parameter. */
function inList(column: string, values: readonly string[]): { sql: string; params: SqlValue[] } {
  return { sql: `${column} IN (SELECT value FROM json_each(?))`, params: [JSON.stringify(values)] };
}

/** WHERE clauses and parameters of a heads filter (heads: head_id = id; default statuses ['live']). */
function headsWhere(filter: HeadFilter, cursor: string | undefined): { where: string; params: SqlValue[] } {
  const clauses = ["m.head_id = m.id", "m.text IS NOT NULL"];
  const params: SqlValue[] = [];
  const add = (clause: { sql: string; params: SqlValue[] }): void => {
    clauses.push(clause.sql);
    params.push(...clause.params);
  };
  add(inList("m.status", filter.statuses ?? ["live"]));
  if (filter.scopes !== undefined) add(inList("m.scope", filter.scopes));
  if (filter.kinds !== undefined) add(inList("m.kind", filter.kinds));
  if (filter.pinned !== undefined) add({ sql: "m.pinned = ?", params: [filter.pinned ? 1 : 0] });
  if (cursor !== undefined) {
    // Keyset: strictly older than the last order key returned (row-value comparison).
    add({ sql: "(m.hlc, m.device_id, m.id) < (?, ?, ?)", params: [...decodeCursor(cursor, 3)] });
  }
  return { where: clauses.join(" AND "), params };
}

function heads(db: SqliteDriver, filter: HeadFilter, page: PageRequest): Page<MemoryRecord> {
  requireInRange("heads limit", page.limit, HEADS_LIMIT);
  const { where, params } = headsWhere(filter, page.cursor);
  const rows = db
    .prepare(`SELECT ${M_COLUMNS} FROM memories m WHERE ${where} ${NEWEST_FIRST} LIMIT ?`)
    .all<MemoryRow>(...params, page.limit + 1);
  const { items, hasMore } = trimPage(rows, page.limit);
  const last = items[items.length - 1];
  return {
    items: items.map(rowToRecord),
    nextCursor: hasMore && last !== undefined ? encodeCursor([last.hlc, last.device_id, last.id]) : null,
  };
}

function scopeCounts(db: SqliteDriver): ScopeCount[] {
  return db
    .prepare(
      `SELECT scope, sum(status = 'live') AS live, sum(status = 'expired') AS expired
       FROM memories WHERE head_id = id AND text IS NOT NULL AND status IN ('live', 'expired')
       GROUP BY scope ORDER BY scope`,
    )
    .all<{ scope: ScopeCount["scope"]; live: number; expired: number }>();
}

function chain(db: SqliteDriver, id: string): MemoryRecord[] {
  return db
    .prepare(
      `SELECT ${MEMORY_COLUMNS} FROM memories
       WHERE component_root = (SELECT component_root FROM memories WHERE id = ?)
       ORDER BY hlc, device_id, id`,
    )
    .all<MemoryRow>(id)
    .map(rowToRecord);
}

/** The ordering is applied in SQL, before LIMIT: pinned, use count, last activity, newest. */
function contextCandidates(db: SqliteDriver, scopes: readonly string[], limit: number): MemoryRecord[] {
  requirePositiveInt("contextCandidates limit", limit);
  return db
    .prepare(
      `SELECT ${M_COLUMNS} FROM memories m LEFT JOIN usage u ON u.component_root = m.component_root
       WHERE m.status = 'live' AND m.text IS NOT NULL AND m.scope IN (SELECT value FROM json_each(?))
       ORDER BY m.pinned DESC, coalesce(u.use_count, 0) DESC, coalesce(u.last_used_at, m.created_at) DESC,
                m.hlc DESC, m.device_id DESC, m.id DESC
       LIMIT ?`,
    )
    .all<MemoryRow>(JSON.stringify(scopes), limit)
    .map(rowToRecord);
}

/** `body_dropped = 0` leaves out what was forgotten, trimmed or expired away. */
const UNFETCHED_HEADS = `
  SELECT m.id FROM memories m JOIN ops o ON o.op_id = m.id
  WHERE m.status = 'live' AND m.text IS NULL AND m.head_id = m.id AND o.body_dropped = 0
  ORDER BY m.id`;

export function createMemoryReads(
  db: SqliteDriver,
): Pick<MemoryReads, "get" | "heads" | "scopeCounts" | "chain" | "unfetchedHeads" | "contextCandidates"> {
  return {
    get: async (id) => {
      const row = db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE id = ?`).get<MemoryRow>(id);
      return row === undefined ? null : rowToRecord(row);
    },
    heads: async (filter, page) => heads(db, filter, page),
    scopeCounts: async () => scopeCounts(db),
    chain: async (id) => chain(db, id),
    unfetchedHeads: async () => db.prepare(UNFETCHED_HEADS).all<{ id: string }>().map((row) => row.id),
    contextCandidates: async (scopes, limit) => contextCandidates(db, scopes, limit),
  };
}
