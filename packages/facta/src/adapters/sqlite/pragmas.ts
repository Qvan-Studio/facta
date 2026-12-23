import type { SqliteDriver } from "./driver.ts";

const BUSY_TIMEOUT_MS = 5000;
/** Up to this much of the file is read through a memory map; what lies beyond it is read as usual. */
const MMAP_BYTES = 256 * 1024 * 1024;

/**
 * Per-connection settings; call on every open. `journal_mode = WAL` is persistent in the file,
 * the rest are not.
 *
 * synchronous = FULL, not NORMAL: local writes are rare and user-made, and an op that exists only
 * on this device must survive power loss, not only a process kill. secure_delete (with the FTS5
 * option set in 0001) serves "forget means forget": dropped text must not linger in free pages.
 *
 * mmap_size: every vector search reads all vectors of the scope (about 30 MB for 10,000 memories),
 * far more than the page cache holds. Mapped, they are not copied on each search. The price: a disk
 * read error ends the process instead of raising SQLITE_IOERR (https://www.sqlite.org/mmap.html).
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
    PRAGMA mmap_size = ${MMAP_BYTES};
  `);
}
