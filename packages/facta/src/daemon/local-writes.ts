import type { Store, StoreTx } from "../core/ports/index.ts";

/*
 * The after-commit hook of local writes. Every write goes through `Store.transact`, whoever asked
 * for it (socket, HTTP hooks, viewer, extraction), so this is the one place that sees them all.
 * Ops pulled from a relay carry another device's id and do not count.
 */

export function watchLocalWrites(store: Store, localDeviceId: string, onWrite: () => void): Store {
  return {
    ...store,
    async transact<T>(fn: (tx: StoreTx) => T): Promise<T> {
      let wrote = false;
      const result = await store.transact((tx) =>
        fn({
          ...tx,
          ops: {
            ...tx.ops,
            append: (op) => {
              const outcome = tx.ops.append(op);
              wrote ||= outcome === "inserted" && op.deviceId === localDeviceId;
              return outcome;
            },
          },
        }),
      );
      if (wrote) onWrite();
      return result;
    },
  };
}
