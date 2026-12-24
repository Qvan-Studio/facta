import type { Store } from "../core/ports/index.ts";

/* The demoted fork successors this device has shown its user in `facta status`. */

export const SEEN_FORKS = "seenForks";

export async function readSeenForks(store: Store): Promise<ReadonlySet<string>> {
  const value = await store.sync.getValue(SEEN_FORKS);
  return new Set(value === undefined ? [] : (JSON.parse(value) as string[]));
}

/** Call once the list has reached whoever asked for it, not when it is read. */
export async function markForksSeen(store: Store, demotedIds: readonly string[]): Promise<void> {
  const seen = await readSeenForks(store);
  const fresh = demotedIds.filter((id) => !seen.has(id));
  if (fresh.length === 0) return;
  const next = JSON.stringify([...seen, ...fresh]);
  await store.transact((tx) => tx.sync.setValue(SEEN_FORKS, next));
}
