import { openNodeDriver } from "../../src/adapters/sqlite/driver-node.ts";
import type { SqliteDriver } from "../../src/adapters/sqlite/driver.ts";

/** A second connection to the store's file, for tests that look at the tables themselves. */
export function openRaw(path: string): SqliteDriver {
  return openNodeDriver(path);
}

export interface VectorEntry {
  readonly fingerprint: string;
  readonly seq: number;
  readonly scopeId: number;
  readonly searchable: number;
  readonly bytes: string; // hex of the embedding
}

/** Every row of every vec0 table named in vec_indexes. */
export function readVectors(db: SqliteDriver): VectorEntry[] {
  const indexes = db.prepare("SELECT fingerprint, table_name FROM vec_indexes ORDER BY fingerprint").all<{
    fingerprint: string;
    table_name: string;
  }>();
  return indexes.flatMap(({ fingerprint, table_name }) =>
    db
      .prepare(`SELECT rowid AS seq, embedding, scope_id, searchable FROM ${table_name} ORDER BY rowid`)
      .all<{ seq: number; embedding: Uint8Array; scope_id: number; searchable: number }>()
      .map((row) => ({
        fingerprint,
        seq: row.seq,
        scopeId: row.scope_id,
        searchable: row.searchable,
        bytes: Buffer.from(row.embedding).toString("hex"),
      })),
  );
}

export const count = (db: SqliteDriver, table: string): number =>
  db.prepare(`SELECT count(*) AS n FROM ${table}`).get<{ n: number }>()?.n ?? -1;

export const integrityCheck = (db: SqliteDriver): string | undefined =>
  db.prepare("PRAGMA integrity_check").get<{ integrity_check: string }>()?.integrity_check;

/** vec0 shadow tables left in the schema, by virtual-table name (vec_<hash>). */
export function vecTableNames(db: SqliteDriver): string[] {
  return db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'vec_[0-9a-f]*' AND sql LIKE 'CREATE VIRTUAL%' ORDER BY name")
    .all<{ name: string }>()
    .map((row) => row.name);
}
