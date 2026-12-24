/*
 * The SQLite seam: the only relay file that imports the binding (node:sqlite, the one the design's
 * "Decisions" records). Everything above it is synchronous, so a transaction never interleaves with
 * another request.
 */
import { DatabaseSync } from "node:sqlite";

export type SqlValue = null | number | string;

export interface SqliteDriver {
  exec(sql: string): void;
  /** The number of rows changed. */
  run(sql: string, ...params: SqlValue[]): number;
  get<T>(sql: string, ...params: SqlValue[]): T | undefined;
  all<T>(sql: string, ...params: SqlValue[]): T[];
  inTransaction(): boolean;
  close(): void;
}

/** STRICT tables need this. */
const MIN_SQLITE = [3, 37] as const;

/*
 * busy_timeout first: switching to WAL takes a lock. recursive_triggers: without it INSERT OR
 * REPLACE deletes the old row without firing the delete triggers. synchronous = FULL: a client
 * drops nothing once the relay has acknowledged it, so a commit must survive power loss.
 */
const PRAGMAS = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;
  PRAGMA recursive_triggers = ON;
`;

function checkVersion(db: DatabaseSync): void {
  const { v } = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
  const [major = 0, minor = 0] = v.split(".").map(Number);
  if (major < MIN_SQLITE[0] || (major === MIN_SQLITE[0] && minor < MIN_SQLITE[1])) {
    throw new Error(`facta relay needs SQLite ${MIN_SQLITE.join(".")} or newer; this Node.js bundles SQLite ${v}.`);
  }
}

export function openDriver(path: string): SqliteDriver {
  const db = new DatabaseSync(path);
  try {
    checkVersion(db);
    db.exec(PRAGMAS);
  } catch (error) {
    db.close();
    throw error;
  }
  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const prepare = (sql: string): ReturnType<DatabaseSync["prepare"]> => {
    const cached = statements.get(sql) ?? db.prepare(sql);
    statements.set(sql, cached);
    return cached;
  };
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, ...params) => Number(prepare(sql).run(...params).changes),
    get: <T>(sql: string, ...params: SqlValue[]) => prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: SqlValue[]) => prepare(sql).all(...params) as T[],
    inTransaction: () => db.isTransaction,
    close() {
      statements.clear();
      db.close();
    },
  };
}

/** `fn` commits as a whole or not at all. It must be synchronous. */
export function transaction<T>(db: SqliteDriver, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite may have ended the transaction itself (for example on a full disk).
    if (db.inTransaction()) db.exec("ROLLBACK");
    throw error;
  }
}
