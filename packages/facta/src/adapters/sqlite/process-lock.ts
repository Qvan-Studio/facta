import { openNodeDriver } from "./driver-node.ts";
import type { SqliteDriver } from "./driver.ts";

/*
 * The single-instance lock: an exclusive SQLite lock on a file, held for the life of the process.
 * The kernel drops it when the process dies, even on SIGKILL, so there is no stale-lock cleanup
 * and no pid-reuse hazard. The lock file lives under FACTA_HOME, which must be on a local disk:
 * SQLite locks are unreliable on some network file systems.
 */

export interface ProcessLock {
  release(): void;
}

export class LockHeldError extends Error {
  constructor() {
    super("Another Facta process holds the lock");
    this.name = "LockHeldError";
  }
}

const SQLITE_BUSY = 5;
const SQLITE_BUSY_PRIMARY_MASK = 0xff; // extended codes keep the primary code in the low byte

function isBusy(error: unknown): boolean {
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  if (typeof errcode === "number") return (errcode & SQLITE_BUSY_PRIMARY_MASK) === SQLITE_BUSY;
  return typeof message === "string" && /database is locked/i.test(message);
}

/** Throws LockHeldError when another connection (in this or another process) holds the lock. */
export function acquireProcessLock(path: string): ProcessLock {
  let db: SqliteDriver | undefined;
  try {
    // Opening can already hit the holder's lock (sqlite-vec reads the file), so it is inside the try.
    db = openNodeDriver(path);
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    throw isBusy(error) ? new LockHeldError() : error;
  }
  const held = db;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        held.exec("ROLLBACK");
      } finally {
        held.close();
      }
    },
  };
}
