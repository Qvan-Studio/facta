import type { MemoryScope } from "../op/types.ts";

/*
 * Boosts are multiplicative factors on the RRF score. Scope and pin are fixed product choices;
 * the recency constants are calibrated on the eval.
 */

const DAY_MS = 86_400_000;

/** Fixed (not tuned): current-repo memories rank above global ones. */
export const SCOPE_BOOST = 1.5;
/** Fixed (not tuned): pinned memories rank above unpinned ones. */
export const PIN_BOOST = 1.3;
/*
 * Calibrated 2026-12-22 on bge-base-en-v1.5 q8 (rev 4d6cd88), see
 * packages/eval/calibration/bge-base-en-v1.5-q8-4d6cd88.json. The half-life went from 30 to 365
 * days (30 scores 0.066 lower on the dev objective), so recency is nearly flat over a few weeks.
 * The minimum factor was kept: it is the starting value and within 0.002 of the best.
 */
export const RECENCY_HALF_LIFE_DAYS = 365;
export const RECENCY_MIN_FACTOR = 0.5; // very old memories keep half their score, never 0

export interface RecencyOptions {
  readonly halfLifeDays: number;
  readonly minFactor: number;
}

export const DEFAULT_RECENCY: RecencyOptions = {
  halfLifeDays: RECENCY_HALF_LIFE_DAYS,
  minFactor: RECENCY_MIN_FACTOR,
};

/** SCOPE_BOOST for a repo-scoped memory in the current repo; 1 for global or other repos. */
export function scopeFactor(scope: MemoryScope, currentScope: MemoryScope | null): number {
  return currentScope !== null && currentScope !== "global" && scope === currentScope ? SCOPE_BOOST : 1;
}

export function pinFactor(pinned: boolean): number {
  return pinned ? PIN_BOOST : 1;
}

/**
 * minFactor + (1 - minFactor) * 0.5 ** (ageDays / halfLifeDays), with
 * ageDays = max(0, now - lastActiveAt) / 86_400_000 (a future timestamp from clock skew counts
 * as age 0). RangeError if halfLifeDays <= 0 or minFactor is outside [0, 1].
 */
export function recencyFactor(lastActiveAt: number, now: number, recency: RecencyOptions = DEFAULT_RECENCY): number {
  const { halfLifeDays, minFactor } = recency;
  if (!(halfLifeDays > 0)) throw new RangeError(`halfLifeDays must be > 0, got ${halfLifeDays}`);
  if (!(minFactor >= 0 && minFactor <= 1)) throw new RangeError(`minFactor must be in [0, 1], got ${minFactor}`);
  const ageDays = Math.max(0, now - lastActiveAt) / DAY_MS;
  return minFactor + (1 - minFactor) * 0.5 ** (ageDays / halfLifeDays);
}
