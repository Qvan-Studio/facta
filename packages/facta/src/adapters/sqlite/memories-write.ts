import type { StoreTx } from "../../core/ports/index.ts";
import type { ComponentState, VersionState } from "../../core/reduce/index.ts";
import type { SqliteDriver, SqlValue } from "./driver.ts";
import { MEMORY_COLUMNS, versionToColumns, type MemoryColumns, type MemoryRow } from "./rows.ts";
import { deleteVectors, scopeIdOf, setVectorFlags } from "./vector-index.ts";

/*
 * tx.memories.replaceComponent: make the materialized rows of one reduced component equal its
 * state. Plain INSERT, UPDATE and DELETE only, never INSERT OR REPLACE on `memories`: the row
 * REPLACE deletes fires no delete trigger, and the FTS index would keep the old entry. The FTS
 * triggers (0001) keep the keyword index equal to the searchable set; the vectors of a version
 * with content are kept, and only their `searchable` flag follows its status, so a version that
 * becomes the head again needs no new embedding.
 */

const CONTENT_COLUMNS: readonly (keyof MemoryColumns)[] = ["scope", "kind", "tags", "text", "origin"];

interface Write {
  readonly db: SqliteDriver;
  /** A body or vector went away: the transaction truncates the WAL after COMMIT. */
  readonly markContentDropped: () => void;
}

/** Rows of the state's versions, plus every row sharing a component_root with one of them. */
function loadRows(db: SqliteDriver, versionIds: readonly string[]): MemoryRow[] {
  const ids = JSON.stringify(versionIds);
  return db
    .prepare(
      `SELECT ${MEMORY_COLUMNS} FROM memories
       WHERE id IN (SELECT value FROM json_each(?))
          OR component_root IN (SELECT component_root FROM memories WHERE id IN (SELECT value FROM json_each(?)))`,
    )
    .all<MemoryRow>(ids, ids);
}

function insertVersion(db: SqliteDriver, id: string, columns: MemoryColumns): void {
  const names = Object.keys(columns);
  db.prepare(`INSERT INTO memories (id, ${names.join(", ")}) VALUES (?${", ?".repeat(names.length)})`).run(
    id,
    ...Object.values(columns),
  );
}

/** The columns to write: those that differ, and the content ones only when content arrived or went. */
function changedColumns(row: MemoryRow, desired: MemoryColumns): [string, SqlValue][] {
  const current = row as unknown as Record<string, SqlValue>;
  const contentChanged = (row.text === null) !== (desired.text === null);
  return (Object.entries(desired) as [keyof MemoryColumns, SqlValue][]).filter(
    ([name, value]) => current[name] !== value && (contentChanged || !CONTENT_COLUMNS.includes(name)),
  );
}

function updateVersion(w: Write, row: MemoryRow, desired: MemoryColumns): void {
  const changes = changedColumns(row, desired);
  if (changes.length === 0) return;
  const set = changes.map(([name]) => `${name} = ?`).join(", ");
  w.db.prepare(`UPDATE memories SET ${set} WHERE seq = ?`).run(...changes.map(([, value]) => value), row.seq);
  const dropped = row.text !== null && desired.text === null;
  if (dropped) {
    deleteVectors(w.db, row.seq);
    w.markContentDropped();
  } else if (row.text !== null && row.scope !== null && desired.status !== row.status) {
    setVectorFlags(w.db, row.seq, desired.status === "live", scopeIdOf(w.db, row.scope));
  }
}

function writeVersion(w: Write, version: VersionState, row: MemoryRow | undefined, componentId: string, pinned: boolean): void {
  const desired = versionToColumns(version, componentId, pinned);
  if (row === undefined) insertVersion(w.db, version.id, desired);
  else updateVersion(w, row, desired);
}

/** A safety net: #7's components only grow, but a row the state no longer names must not linger. */
function deleteRow(w: Write, row: MemoryRow): void {
  deleteVectors(w.db, row.seq);
  w.db.prepare("DELETE FROM memories WHERE seq = ?").run(row.seq);
  if (row.text !== null) w.markContentDropped();
}

function replaceChains(db: SqliteDriver, state: ComponentState, roots: ReadonlySet<string>): void {
  db.prepare("DELETE FROM chains WHERE component_root IN (SELECT value FROM json_each(?))").run(
    JSON.stringify([...roots]),
  );
  const insert = db.prepare(
    `INSERT INTO chains (head_id, component_root, pinned, pin_op_id, manual, created_at, has_used_touch,
                         last_surfaced_touch_at, expired, expire_op_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const chain of state.chains) {
    insert.run(
      chain.headId,
      state.componentId,
      chain.pinned ? 1 : 0,
      chain.pinOpId,
      chain.manual ? 1 : 0,
      chain.createdAt,
      chain.touches.used ? 1 : 0,
      chain.touches.lastSurfacedAt,
      chain.expired ? 1 : 0,
      chain.expireOpId,
    );
  }
}

/** Folds the usage row of `from` into `into` (counts add, each timestamp keeps the later) and deletes it. */
function mergeUsage(db: SqliteDriver, into: string, from: string): void {
  // Multi-argument max() is NULL when any argument is NULL: coalesce each side to the other.
  const later = (column: string): string =>
    `${column} = max(coalesce(usage.${column}, excluded.${column}), coalesce(excluded.${column}, usage.${column}))`;
  db.prepare(
    `INSERT INTO usage (component_root, use_count, last_used_at, last_surfaced_at, last_surfaced_touch_at)
     SELECT ?, use_count, last_used_at, last_surfaced_at, last_surfaced_touch_at FROM usage WHERE component_root = ?
     ON CONFLICT (component_root) DO UPDATE SET use_count = usage.use_count + excluded.use_count,
       ${later("last_used_at")}, ${later("last_surfaced_at")}, ${later("last_surfaced_touch_at")}`,
  ).run(into, from);
  db.prepare("DELETE FROM usage WHERE component_root = ?").run(from);
}

function replaceComponent(w: Write, state: ComponentState): void {
  const versionIds = state.versions.map((version) => version.id);
  const existing = new Map(loadRows(w.db, versionIds).map((row) => [row.id, row]));
  const roots = new Set([state.componentId, ...[...existing.values()].map((row) => row.component_root)]);
  const pinnedBy = new Map<string, boolean>();
  for (const chain of state.chains) chain.versionIds.forEach((id) => pinnedBy.set(id, chain.pinned));

  for (const version of state.versions) {
    writeVersion(w, version, existing.get(version.id), state.componentId, pinnedBy.get(version.id) ?? false);
  }
  const wanted = new Set(versionIds);
  for (const row of existing.values()) if (!wanted.has(row.id)) deleteRow(w, row);
  replaceChains(w.db, state, roots);
  for (const root of roots) if (root !== state.componentId) mergeUsage(w.db, state.componentId, root);
}

export function createTxMemories(db: SqliteDriver, markContentDropped: () => void): StoreTx["memories"] {
  return { replaceComponent: (state) => replaceComponent({ db, markContentDropped }, state) };
}
