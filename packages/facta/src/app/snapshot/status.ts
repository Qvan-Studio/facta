import type { Store } from "../../core/ports/index.ts";
import { readValue } from "./state.ts";
import { KEYS, type LastSeenSnapshot, type Rejection } from "./types.ts";

/* What `facta status` says about snapshots and resync. The excerpts are for the user's terminal. */

export interface SnapshotStatus {
  readonly lastSeenId: string | null;
  readonly lastProducedAt: string | null;
  readonly lastBootstrapAt: string | null;
  readonly lastRejection: string | null;
  readonly lastRejectedAt: string | null;
  readonly lastProduceError: string | null;
}

const isoOf = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export async function readSnapshotStatus(store: Store): Promise<SnapshotStatus> {
  const rejection = await readValue<Rejection>(store, KEYS.lastRejection);
  return {
    lastSeenId: (await readValue<LastSeenSnapshot>(store, KEYS.lastSeen))?.id ?? null,
    lastProducedAt: isoOf(await readValue<number>(store, KEYS.lastProducedAt)),
    lastBootstrapAt: isoOf(await readValue<number>(store, KEYS.lastBootstrapAt)),
    lastRejection: rejection?.why ?? null,
    lastRejectedAt: isoOf(rejection?.at ?? null),
    lastProduceError: await readValue<string>(store, KEYS.lastProduceError),
  };
}

async function readSeenIgnored(store: Store): Promise<ReadonlySet<string>> {
  return new Set((await readValue<string[]>(store, KEYS.seenIgnored)) ?? []);
}

/** Listed entries, each with whether an earlier answer showed it. */
export async function readIgnoredAfterResync(store: Store, limit: number) {
  const entries = await store.sync.ignoredAfterResync(limit);
  const seen = await readSeenIgnored(store);
  const listed = entries.map((entry) => ({ ...entry, seen: seen.has(entry.opId) }));
  return { entries: listed, total: await store.sync.ignoredAfterResyncCount() };
}

/** Call once the list has reached whoever asked for it, not when it is read. */
export async function markIgnoredSeen(store: Store, opIds: readonly string[]): Promise<void> {
  const seen = await readSeenIgnored(store);
  const fresh = opIds.filter((id) => !seen.has(id));
  if (fresh.length === 0) return;
  const next = JSON.stringify([...seen, ...fresh]);
  await store.transact((tx) => tx.sync.setValue(KEYS.seenIgnored, next));
}
