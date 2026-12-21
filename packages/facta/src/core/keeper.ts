import type { HistoryRetention } from "./op/types.ts";

/*
 * Keeper and prune timing rules (docs/design.md, "Prune"). Pure: callers pass `now`.
 * Boundaries: "within 180 days" is inclusive (<=); "older than 90 days" is strict (>).
 */

export const DAY_MS = 86_400_000;
export const KEEPER_WINDOW_DAYS = 180;
export const SURFACED_TOUCH_INTERVAL_DAYS = 30;
export const TRIM_AFTER_DAYS = 90;
/** For #34: content of an Expire left standing this long is deleted (docs/design.md, "Prune"). */
export const EXPIRED_CONTENT_RETENTION_DAYS = 90;

/** Structural input; the Store port's ChainKeeperFacts is assignable (port-compat.test.ts). */
export interface KeeperInput {
  readonly pinned: boolean;
  readonly manual: boolean; // any version of the chain has source 'manual' ('agent' does not count)
  readonly hasUsedTouch: boolean; // any Touch{kind:'used'} in the component, any device
  readonly createdAt: number; // createdAt of the chain's head version
  readonly lastSurfacedTouchAt: number | null; // wall ms of the latest Touch{kind:'surfaced'}, any device
}

/** Kept if pinned || manual || hasUsedTouch || now - max(createdAt, lastSurfacedTouchAt ?? -Inf) <= window. */
export function isKeeper(input: KeeperInput, now: number): boolean {
  if (input.pinned || input.manual || input.hasUsedTouch) return true;
  const lastActivity = Math.max(input.createdAt, input.lastSurfacedTouchAt ?? Number.NEGATIVE_INFINITY);
  return now - lastActivity <= KEEPER_WINDOW_DAYS * DAY_MS;
}

/**
 * Expire cutoff = start of the keeper window (now - 180 days), not `now`. A Touch made on an
 * offline device A inside the window must revive a chain that device B expired. A's Touch has an
 * HLC before B's prune time but after `now - 180 days`; with cutoff = now it would not revive.
 */
export function expireCutoffMs(now: number): number {
  return now - KEEPER_WINDOW_DAYS * DAY_MS;
}

/** True when this device has emitted no surfaced Touch for the chain in the last 30 days. */
export function needsSurfacedTouch(lastSurfacedTouchAt: number | null, now: number): boolean {
  return lastSurfacedTouchAt === null || now - lastSurfacedTouchAt >= SURFACED_TOUCH_INTERVAL_DAYS * DAY_MS;
}

/** Structural input; the Store port's TrimFacts is assignable (port-compat.test.ts). */
export interface TrimCandidate {
  readonly isHead: boolean;
  readonly createdAt: number;
  readonly trimmed: boolean;
  readonly forgotten: boolean;
  readonly forkDemoted: boolean; // demoted successor of a fork: never trimmed by this rule
}

/**
 * history === 'trim' && !isHead && !trimmed && !forgotten && !forkDemoted && now - createdAt > 90 days.
 * The default when a group has no setting is 'keep'; the caller resolves null to 'keep'.
 */
export function isTrimEligible(version: TrimCandidate, now: number, history: HistoryRetention): boolean {
  return (
    history === "trim" &&
    !version.isHead &&
    !version.trimmed &&
    !version.forgotten &&
    !version.forkDemoted &&
    now - version.createdAt > TRIM_AFTER_DAYS * DAY_MS
  );
}
