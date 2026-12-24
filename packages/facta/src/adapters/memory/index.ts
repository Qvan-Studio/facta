import type { Store } from "../../core/ports/index.ts";
import { createMemoryReads, createTxMemories } from "./memories.ts";
import { createOpReads, createSettingsReads, createTxOps } from "./op-log.ts";
import { createSyncReads, createSyncWrites } from "./sync.ts";
import { copyTables, emptyTables, type Tables } from "./tables.ts";
import { createTransactor } from "./transact.ts";
import { createUsageStore, createVectorStore } from "./usage.ts";

/**
 * The in-memory reference adapter: the contract suite's first implementation, used by tests.
 * Every commit swaps in a whole new `Tables` value; a copy per write is O(n), which is fine for
 * a test double and keeps readers isolated from half-applied writes.
 */
export function createMemoryStore(): Store {
  let tables: Tables = emptyTables();
  let closed = false;
  const read = (): Tables => tables;
  const commit = (next: Tables): void => {
    tables = next;
  };
  /** Usage and vector writes: copy, change the copy, swap. Synchronous, so atomic. */
  const mutate = (apply: (draft: Tables) => void): void => {
    const draft = copyTables(tables);
    apply(draft);
    commit(draft);
  };

  const transactor = createTransactor({
    read,
    commit,
    makeTx: (draft) => ({ ops: createTxOps(draft), memories: createTxMemories(draft), sync: createSyncWrites(draft) }),
  });

  return {
    transact: (fn) =>
      closed ? Promise.reject(new Error("store is closed")) : transactor.transact(fn),
    ops: createOpReads(read),
    memories: createMemoryReads(read),
    usage: createUsageStore(read, mutate),
    settings: createSettingsReads(read),
    vectors: createVectorStore(read, mutate),
    sync: createSyncReads(read),
    close: async () => {
      closed = true;
      await transactor.idle();
    },
  };
}
