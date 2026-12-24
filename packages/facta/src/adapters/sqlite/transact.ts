import type { StoreTx } from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import { NestedTransactionError, type WriteLock } from "./write-lock.ts";
import { rollbackIfOpen } from "./write-tx.ts";

/** What the tx methods tell the transaction about itself. */
export interface TxHooks {
  /** A body was dropped: truncate the WAL after COMMIT so old page images of it leave the file. */
  readonly markContentDropped: () => void;
}

export interface TransactDeps {
  readonly db: SqliteDriver;
  readonly lock: WriteLock;
  readonly createTx: (hooks: TxHooks) => StoreTx;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** A leaked `tx` must not write once its transaction ended. */
function guardTx(tx: StoreTx, isOpen: () => boolean): StoreTx {
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      if (!isOpen()) throw new Error("tx used after its transact callback ended");
      return fn(...args);
    };
  return {
    ops: {
      append: guard(tx.ops.append),
      component: guard(tx.ops.component),
      forComponent: guard(tx.ops.forComponent),
      dropBody: guard(tx.ops.dropBody),
      restoreBody: guard(tx.ops.restoreBody),
      discardUnpushed: guard(tx.ops.discardUnpushed),
    },
    memories: { replaceComponent: guard(tx.memories.replaceComponent) },
    sync: {
      pending: guard(tx.sync.pending),
      getValue: guard(tx.sync.getValue),
      saveEnvelope: guard(tx.sync.saveEnvelope),
      setPushState: guard(tx.sync.setPushState),
      dropContentCiphertext: guard(tx.sync.dropContentCiphertext),
      setPullFrontier: guard(tx.sync.setPullFrontier),
      putPending: guard(tx.sync.putPending),
      removePending: guard(tx.sync.removePending),
      recordRejected: guard(tx.sync.recordRejected),
      setValue: guard(tx.sync.setValue),
      queueRelayDelete: guard(tx.sync.queueRelayDelete),
      markRelayDeleted: guard(tx.sync.markRelayDeleted),
      recordContentGone: guard(tx.sync.recordContentGone),
      clearContentGone: guard(tx.sync.clearContentGone),
      recordIgnoredAfterResync: guard(tx.sync.recordIgnoredAfterResync),
    },
  };
}

/** Best effort: the commit already succeeded, so a busy or failed checkpoint is not an error. */
function truncateWal(db: SqliteDriver): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // The next checkpoint will get it.
  }
}

/**
 * `transact` for one connection. Writers queue on the lock; BEGIN, the synchronous callback and
 * COMMIT run in one synchronous block, so no await ever sits inside a transaction and no read
 * can run while one is open (one connection is enough).
 */
export function createTransact(deps: TransactDeps): <T>(fn: (tx: StoreTx) => T) => Promise<T> {
  const { db, lock, createTx } = deps;
  let inCallback = false;

  function runOnce<T>(fn: (tx: StoreTx) => T): T {
    let contentDropped = false;
    let open = true;
    const tx = guardTx(createTx({ markContentDropped: () => (contentDropped = true) }), () => open);
    db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      inCallback = true;
      result = fn(tx);
      if (isThenable(result)) {
        // The callback's own promise may still reject later; the caller gets the TypeError instead.
        Promise.resolve(result).catch(() => undefined);
        throw new TypeError("transact callback must be synchronous");
      }
      open = false;
      inCallback = false;
      db.exec("COMMIT");
    } catch (error) {
      open = false;
      inCallback = false;
      rollbackIfOpen(db);
      throw error;
    }
    if (contentDropped) truncateWal(db);
    return result;
  }

  return (fn) => {
    // Checked at call time: the callback is synchronous, so a nested call arrives while it runs.
    if (inCallback) return Promise.reject(new NestedTransactionError());
    return lock.run(() => runOnce(fn));
  };
}
