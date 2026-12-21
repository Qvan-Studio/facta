import type { Store } from "../../core/ports/index.ts";
import { createSettingsReads } from "./settings-repo.ts";
import type { SqliteDriver } from "./driver.ts";
import { openNodeDriver } from "./driver-node.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations/index.ts";
import { memoryReadsStub, notImplemented, usageStub, vectorsStub } from "./not-implemented.ts";
import { createOpReads, createTxOps } from "./ops-repo.ts";
import { applyConnectionPragmas } from "./pragmas.ts";
import { createTransact } from "./transact.ts";
import { createWriteLock } from "./write-lock.ts";

export interface SqliteStoreOptions {
  readonly path: string; // `${FACTA_HOME}/facta.db` in the daemon
  /** The embedder's active index. #16 uses it to check vector dimensions and to retire the
   *  tables of other fingerprints once this one is fully embedded. Omitted: keep every table. */
  readonly vectorIndex?: { readonly fingerprint: string; readonly dimensions: number };
  readonly now?: () => number; // ms; received_at, applied_at, created_at of indexes
}

function openDatabase(path: string, now: () => number): SqliteDriver {
  const db = openNodeDriver(path);
  try {
    applyConnectionPragmas(db);
    migrate(db, MIGRATIONS, now);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * The SQLite adapter, part 1 (#15): driver, schema, `transact`, the op log and settings. The
 * memory, usage and vector methods belong to #16 and fail loudly until then.
 */
export async function createSqliteStore(opts: SqliteStoreOptions): Promise<Store> {
  const now = opts.now ?? Date.now;
  const db = openDatabase(opts.path, now);
  const lock = createWriteLock();
  let closed = false;

  const transact = createTransact({
    db,
    lock,
    createTx: (hooks) => ({
      ops: createTxOps(db, now, hooks.markContentDropped),
      memories: { replaceComponent: notImplemented },
    }),
  });

  return {
    transact: (fn) => (closed ? Promise.reject(new Error("store is closed")) : transact(fn)),
    ops: createOpReads(db),
    memories: memoryReadsStub,
    usage: usageStub,
    settings: createSettingsReads(db),
    vectors: vectorsStub,
    close: async () => {
      if (closed) return;
      closed = true;
      await lock.idle();
      try {
        db.exec("PRAGMA optimize");
      } finally {
        db.close();
      }
    },
  };
}
