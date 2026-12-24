/*
 * When to make a snapshot, which of the listed ones to take, and when to take one at all
 * (docs/design.md, "Sync"). Pure: time comes in.
 */

export const SNAPSHOT_OP_THRESHOLD = 10_000;
export const SNAPSHOT_AGE_MS = 30 * 86_400_000;
export const RESYNC_GAP_MS = 90 * 86_400_000;

export function shouldProduce(i: {
  readonly appliedOpCount: number;
  readonly lastSeen: { readonly headerCount: number; readonly createdWallMs: number } | null;
  readonly firstOpWallMs: number;
  readonly nowMs: number;
}): boolean {
  if (i.appliedOpCount === 0) return false;
  const beyond = i.appliedOpCount - (i.lastSeen?.headerCount ?? 0);
  const age = i.nowMs - (i.lastSeen?.createdWallMs ?? i.firstOpWallMs);
  return beyond > SNAPSHOT_OP_THRESHOLD || age >= SNAPSHOT_AGE_MS;
}

/** Best first: the larger `headerCount`, ties to the larger id. A new array. */
export function chooseSnapshot<T extends { readonly id: string; readonly manifest: { readonly headerCount: number } }>(
  listed: readonly T[],
): readonly T[] {
  return [...listed].sort(
    (a, b) => b.manifest.headerCount - a.manifest.headerCount || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

export function shouldBootstrap(i: {
  /** Ops other devices authored, device-trust ops aside. */
  readonly hasForeignOps: boolean;
  readonly lastPullAtMs: number | null;
  readonly newestSnapshotWallMs: number | null;
  readonly nowMs: number;
  readonly forced: boolean;
}): boolean {
  if (i.forced) return true;
  if (i.newestSnapshotWallMs === null) return false;
  if (!i.hasForeignOps) return true;
  if (i.lastPullAtMs === null) return false;
  return i.nowMs - i.lastPullAtMs > RESYNC_GAP_MS && i.newestSnapshotWallMs > i.lastPullAtMs;
}
