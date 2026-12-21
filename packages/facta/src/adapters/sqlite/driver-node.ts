import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import type { RunResult, SqliteDriver, SqliteStatement, SqlValue } from "./driver.ts";

/** FTS5 `secure-delete` needs 3.42.0 (docs/design.md, "Layers and boundaries"). */
export const MIN_SQLITE_VERSION = "3.42.0";

export interface NodeDriverOptions {
  /** Tests only: raise the minimum to exercise the too-old path. Default MIN_SQLITE_VERSION. */
  readonly minSqliteVersion?: string;
}

function parseVersion(version: string): readonly number[] {
  return version.split(".").map((part) => Number.parseInt(part, 10) || 0);
}

/** Negative when `a` is older than `b`. Numeric per part: 3.10.0 is newer than 3.9.0. */
function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Throws when `found` is older than `minimum`. */
export function checkSqliteVersion(found: string, minimum: string): void {
  if (compareVersions(found, minimum) < 0) {
    throw new Error(`Facta needs SQLite ${minimum} or newer; this Node.js bundles SQLite ${found}.`);
  }
}

function checkVec(db: DatabaseSync): void {
  try {
    db.prepare("SELECT vec_version() AS v").get();
  } catch (cause) {
    throw new Error("The sqlite-vec extension did not load: vec_version() failed.", { cause });
  }
}

function wrapStatement(statement: ReturnType<DatabaseSync["prepare"]>): SqliteStatement {
  return {
    run(...params: readonly SqlValue[]): RunResult {
      const result = statement.run(...params);
      return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
    },
    get: <T>(...params: readonly SqlValue[]): T | undefined => statement.get(...params) as T | undefined,
    all: <T>(...params: readonly SqlValue[]): T[] => statement.all(...params) as T[],
  };
}

/** Opens the file, loads sqlite-vec, then switches extension loading off so nothing else can be
 *  loaded into this connection later. Exported for the driver test; use openNodeDriver. */
export function openNodeDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { allowExtension: true });
  try {
    sqliteVec.load(db);
    db.enableLoadExtension(false);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Opens `path` with node:sqlite and loads sqlite-vec, then turns extension loading off so
 * nothing else can be loaded later. Applies no Facta PRAGMAs (pragmas.ts does), so the daemon's
 * lock file (#20) can reuse this.
 */
export function openNodeDriver(path: string, opts: NodeDriverOptions = {}): SqliteDriver {
  const db = openNodeDatabase(path);
  try {
    const row = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
    checkSqliteVersion(row.v, opts.minSqliteVersion ?? MIN_SQLITE_VERSION);
    checkVec(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const statements = new Map<string, SqliteStatement>();
  return {
    exec: (sql) => db.exec(sql),
    prepare(sql) {
      let statement = statements.get(sql);
      if (statement === undefined) {
        statement = wrapStatement(db.prepare(sql));
        statements.set(sql, statement);
      }
      return statement;
    },
    inTransaction: () => db.isTransaction,
    close: () => {
      statements.clear();
      db.close();
    },
  };
}
