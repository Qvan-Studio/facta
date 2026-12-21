import type { SqliteDriver } from "./driver.ts";
import type { WriteLock } from "./write-lock.ts";

/** ROLLBACK only if SQLite did not already end the transaction (for example on SQLITE_FULL). */
export function rollbackIfOpen(db: SqliteDriver): void {
  if (db.inTransaction()) db.exec("ROLLBACK");
}

/**
 * One short write transaction outside `transact`, for the device-local writers (vectors, usage):
 * queued on the write lock, synchronous between BEGIN IMMEDIATE and COMMIT.
 */
export function writeTx<T>(db: SqliteDriver, lock: WriteLock, fn: () => T): Promise<T> {
  return lock.run(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      rollbackIfOpen(db);
      throw error;
    }
  });
}
