import { createHash } from "node:crypto";
import type { SqliteDriver } from "./driver.ts";
import { big } from "./rows.ts";

/*
 * The lifecycle of the per-fingerprint vec0 tables. One table per embedding fingerprint: a vec0
 * vector column has fixed dimensions, choosing the table in code means no query can mix
 * fingerprints, and retiring a model is one DROP TABLE. Rowid = memories.seq. Table names come
 * from a hash, never from user text, so interpolating them into SQL is safe.
 */

export interface VecIndex {
  readonly fingerprint: string;
  readonly table_name: string;
  readonly dimensions: number;
}

const HASH_CHARS = 16;

export function vecTableName(fingerprint: string): string {
  return `vec_${createHash("sha256").update(fingerprint).digest("hex").slice(0, HASH_CHARS)}`;
}

export function findIndex(db: SqliteDriver, fingerprint: string): VecIndex | undefined {
  return db
    .prepare("SELECT fingerprint, table_name, dimensions FROM vec_indexes WHERE fingerprint = ?")
    .get<VecIndex>(fingerprint);
}

/** The index for `fingerprint`, created on first use. RangeError when it exists with other dimensions. */
export function ensureIndex(db: SqliteDriver, fingerprint: string, dimensions: number, now: number): VecIndex {
  const existing = findIndex(db, fingerprint);
  if (existing !== undefined) {
    if (existing.dimensions !== dimensions) {
      throw new RangeError(
        `Vector has ${dimensions} dimensions but the index for ${fingerprint} has ${existing.dimensions}.`,
      );
    }
    return existing;
  }
  const table = vecTableName(fingerprint);
  db.exec(
    `CREATE VIRTUAL TABLE ${table} USING vec0(embedding float[${dimensions}] distance_metric=cosine, ` +
      "scope_id integer, searchable boolean)",
  );
  db.prepare("INSERT INTO vec_indexes (fingerprint, table_name, dimensions, created_at) VALUES (?, ?, ?, ?)").run(
    fingerprint,
    table,
    dimensions,
    now,
  );
  return { fingerprint, table_name: table, dimensions };
}

/** Retires every index but `keep`: DROP TABLE and the registry row (vector_rows cascade). */
export function dropOtherIndexes(db: SqliteDriver, keep: string): void {
  const others = db
    .prepare("SELECT fingerprint, table_name, dimensions FROM vec_indexes WHERE fingerprint != ?")
    .all<VecIndex>(keep);
  for (const other of others) {
    db.exec(`DROP TABLE ${other.table_name}`);
    db.prepare("DELETE FROM vec_indexes WHERE fingerprint = ?").run(other.fingerprint);
  }
}

/** True when some other fingerprint still has an index (so a retire pass could do something). */
export function hasOtherIndexes(db: SqliteDriver, keep: string): boolean {
  return db.prepare("SELECT 1 AS x FROM vec_indexes WHERE fingerprint != ? LIMIT 1").get(keep) !== undefined;
}

/** scopes.scope_id of `scope`, created on first use. */
export function scopeIdOf(db: SqliteDriver, scope: string): number {
  db.prepare("INSERT INTO scopes (name) VALUES (?) ON CONFLICT (name) DO NOTHING").run(scope);
  const row = db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get<{ scope_id: number }>(scope);
  if (row === undefined) throw new Error(`scope ${scope} was not stored`);
  return row.scope_id;
}

export function findScopeId(db: SqliteDriver, scope: string): number | undefined {
  return db.prepare("SELECT scope_id FROM scopes WHERE name = ?").get<{ scope_id: number }>(scope)?.scope_id;
}

/** The vec0 tables that hold a vector of version `seq` (vector_rows says which). */
function tablesHolding(db: SqliteDriver, seq: number): string[] {
  return db
    .prepare(
      `SELECT i.table_name FROM vector_rows v JOIN vec_indexes i ON i.fingerprint = v.fingerprint
       WHERE v.memory_seq = ?`,
    )
    .all<{ table_name: string }>(seq)
    .map((row) => row.table_name);
}

/** Deletes every vector of version `seq` (all fingerprints) and its vector_rows rows. */
export function deleteVectors(db: SqliteDriver, seq: number): void {
  for (const table of tablesHolding(db, seq)) db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(big(seq));
  db.prepare("DELETE FROM vector_rows WHERE memory_seq = ?").run(seq);
}

/** Keeps the vec0 metadata of version `seq` equal to its row: searchable and scope_id. */
export function setVectorFlags(db: SqliteDriver, seq: number, searchable: boolean, scopeId: number): void {
  for (const table of tablesHolding(db, seq)) {
    db.prepare(`UPDATE ${table} SET searchable = ?, scope_id = ? WHERE rowid = ?`).run(
      big(searchable ? 1 : 0),
      big(scopeId),
      big(seq),
    );
  }
}
