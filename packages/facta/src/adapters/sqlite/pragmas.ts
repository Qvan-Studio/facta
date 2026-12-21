import type { SqliteDriver } from "./driver.ts";

const BUSY_TIMEOUT_MS = 5000;

/**
 * Per-connection settings; call on every open. `journal_mode = WAL` is persistent in the file,
 * the rest are not.
 *
 * synchronous = FULL, not NORMAL: local writes are rare and user-made, and an op that exists only
 * on this device must survive power loss, not only a process kill. secure_delete (with the FTS5
 * option set in 0001) serves "forget means forget": dropped text must not linger in free pages.
 */
export function applyConnectionPragmas(db: SqliteDriver): void {
  // busy_timeout first: switching to WAL takes a lock, and a second process opening the same new
  // file must wait for it instead of failing at once with SQLITE_BUSY.
  db.exec(`
    PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
  `);
}
