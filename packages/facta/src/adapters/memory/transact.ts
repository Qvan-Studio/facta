import type { StoreTx } from "../../core/ports/index.ts";
import { copyTables, type Tables } from "./tables.ts";

export interface TransactHost {
  /** The last committed tables. */
  read(): Tables;
  commit(tables: Tables): void;
  /** The tx methods over a private draft. */
  makeTx(draft: Tables): StoreTx;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** A leaked `tx` must not write: after the callback ends the draft becomes the committed tables. */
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

export interface Transactor {
  transact<T>(fn: (tx: StoreTx) => T): Promise<T>;
  /** Resolves once every transact started so far has settled. */
  idle(): Promise<void>;
}

/**
 * Writers are serialized through a promise chain. Each run copies the committed tables, runs
 * the synchronous callback on the copy, and swaps the copy in only if the callback returned a
 * plain value; draft creation and commit happen in one synchronous block, so no other write can
 * land in between.
 */
export function createTransactor(host: TransactHost): Transactor {
  let queue: Promise<unknown> = Promise.resolve();
  let running = false;

  function runOnce<T>(fn: (tx: StoreTx) => T): T {
    const draft = copyTables(host.read());
    let open = true;
    const tx = guardTx(host.makeTx(draft), () => open);
    running = true;
    let result: T;
    try {
      result = fn(tx);
    } finally {
      running = false;
      open = false;
    }
    if (isThenable(result)) {
      // The callback's own promise may still reject later; the caller gets the TypeError instead.
      Promise.resolve(result).catch(() => undefined);
      throw new TypeError("transact callback must be synchronous");
    }
    host.commit(draft);
    return result;
  }

  return {
    transact<T>(fn: (tx: StoreTx) => T): Promise<T> {
      if (running) return Promise.reject(new Error("nested transact is not supported"));
      const run = queue.then(() => runOnce(fn));
      queue = run.catch(() => undefined);
      return run;
    },
    idle: () => queue.then(() => undefined),
  };
}
