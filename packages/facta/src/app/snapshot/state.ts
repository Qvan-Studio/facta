import type { Store } from "../../core/ports/index.ts";

/* Small values in the store's `sync_kv`, as JSON. An empty string is "no value". */

export async function readValue<T>(store: Store, key: string): Promise<T | null> {
  const text = await store.sync.getValue(key);
  return text === undefined || text === "" ? null : (JSON.parse(text) as T);
}

export function writeValues(store: Store, values: Readonly<Record<string, unknown>>): Promise<void> {
  return store.transact((tx) => {
    for (const [key, value] of Object.entries(values)) tx.sync.setValue(key, value === null ? "" : JSON.stringify(value));
  });
}

const PER_TURN = 25;

/** Hashing and signature checks are CPU work: hand the event loop back so the daemon stays live. */
export async function breathe(index: number): Promise<void> {
  if (index > 0 && index % PER_TURN === 0) await new Promise<void>((resolve) => setImmediate(resolve));
}
