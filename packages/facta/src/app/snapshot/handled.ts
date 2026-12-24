import { TransportError, type SnapshotListing } from "../../core/ports/index.ts";
import { readValue, writeValues } from "./state.ts";
import { KEYS, type Handled, type PendingBootstrap, type Rejection, type SnapshotDeps, type SnapshotRejection } from "./types.ts";

/*
 * What is remembered about listed snapshots: which were already dealt with, so none is downloaded
 * twice, and why the last one was not taken. Both go by the id the relay listed, never by what a
 * served blob calls itself.
 */

/** How often the relay is asked whether it still lists a rejected snapshot. */
const RECHECK_MS = 3_600_000;

export type HandledMap = Readonly<Record<string, Handled>>;

export const isRejection = (handled: Handled): boolean => handled !== "applied" && handled !== "produced";

export async function readHandled(deps: SnapshotDeps): Promise<HandledMap> {
  return (await readValue<HandledMap>(deps.store, KEYS.handled)) ?? {};
}

export async function markHandled(deps: SnapshotDeps, ids: readonly string[], as: Handled): Promise<void> {
  const next = { ...(await readHandled(deps)), ...Object.fromEntries(ids.map((id) => [id, as])) };
  await writeValues(deps.store, { [KEYS.handled]: next });
}

/** Drops what the relay no longer lists, and returns the rest. */
export async function pruneHandled(deps: SnapshotDeps, listed: readonly SnapshotListing[]): Promise<HandledMap> {
  const ids = new Set(listed.map((listing) => listing.id));
  const before = await readHandled(deps);
  const next = Object.fromEntries(Object.entries(before).filter(([id]) => ids.has(id)));
  if (Object.keys(next).length !== Object.keys(before).length) await writeValues(deps.store, { [KEYS.handled]: next });
  return next;
}

/** `facta sync --resync`: the rejected ones get another look. */
export async function forgetRejections(deps: SnapshotDeps): Promise<void> {
  const kept = Object.entries(await readHandled(deps)).filter(([, as]) => !isRejection(as));
  await writeValues(deps.store, { [KEYS.handled]: Object.fromEntries(kept) });
}

export async function noteRejection(deps: SnapshotDeps, why: SnapshotRejection, id: string | null): Promise<void> {
  const at = deps.clock.wallMs();
  await writeValues(deps.store, { [KEYS.lastRejection]: { why, at, id, checkedAt: at } satisfies Rejection });
  deps.log({ event: "snapshot-rejected", why });
}

/** A warning about a listing that failed (no id): one that is answered settles it. */
export async function dropListingRejection(deps: SnapshotDeps): Promise<void> {
  const rejection = await readValue<Rejection>(deps.store, KEYS.lastRejection);
  if (rejection !== null && rejection.id === null) await writeValues(deps.store, { [KEYS.lastRejection]: null });
}

/**
 * After a pull that succeeded: the warning goes once the relay no longer lists what it was about.
 * With no id (the relay would not list), once it lists at all, unless a resync is still asked for.
 */
export async function dropStaleRejection(deps: SnapshotDeps): Promise<void> {
  const rejection = await readValue<Rejection>(deps.store, KEYS.lastRejection);
  if (rejection === null) return;
  const now = deps.clock.wallMs();
  const since = now - rejection.checkedAt; // negative after a clock that ran ahead: ask again
  if (rejection.id !== null && since >= 0 && since < RECHECK_MS) return;
  const pending = await readValue<PendingBootstrap>(deps.store, KEYS.applying);
  if (pending !== null && (rejection.id !== null || pending.forced)) return;
  let listed: readonly SnapshotListing[];
  try {
    listed = await deps.transport.latestSnapshots();
  } catch (error) {
    if (error instanceof TransportError) return;
    throw error;
  }
  const stands = listed.some((listing) => listing.id === rejection.id);
  await writeValues(deps.store, { [KEYS.lastRejection]: stands ? { ...rejection, checkedAt: now } : null });
}
