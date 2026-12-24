import type { Store } from "../../core/ports/index.ts";
import { createMemoryReads } from "./memories-read.ts";
import { createTxMemories } from "./memories-write.ts";
import { createPruneReads } from "./prune-reads.ts";
import { createSearchReads } from "./search.ts";
import { createSettingsReads } from "./settings-repo.ts";
import { createSyncReads, createSyncWrites } from "./sync-repo.ts";
import { createUsageStore } from "./usage-repo.ts";
import { createVectorStore } from "./vectors-repo.ts";
import type { SqliteDriver } from "./driver.ts";
import { openNodeDriver } from "./driver-node.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations/index.ts";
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
  /** Tests only: called by `vectors.set` after the vec0 insert and before COMMIT (the crash test blocks here). */
  readonly onVectorWrite?: () => void;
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
 * The SQLite adapter: driver, schema, `transact`, the op log and settings (#15), and the
 * materialized memories, keyword and vector search, usage and the embed queue (#16).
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
      memories: createTxMemories(db, hooks.markContentDropped),
      sync: createSyncWrites(db, now),
    }),
  });

  return {
    transact: (fn) => (closed ? Promise.reject(new Error("store is closed")) : transact(fn)),
    ops: createOpReads(db),
    memories: { ...createMemoryReads(db), ...createSearchReads(db), ...createPruneReads(db) },
    usage: createUsageStore(db, lock),
    settings: createSettingsReads(db),
    vectors: createVectorStore(db, lock, {
      now,
      ...(opts.vectorIndex === undefined ? {} : { vectorIndex: opts.vectorIndex }),
      ...(opts.onVectorWrite === undefined ? {} : { onVectorWrite: opts.onVectorWrite }),
    }),
    sync: createSyncReads(db),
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
