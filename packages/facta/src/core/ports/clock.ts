import { MAX_DRIFT_MS, type Hlc } from "../hlc.ts";

export interface Clock {
  /** Next HLC for a local op. Throws ClockAheadError while hlcExceedsDriftCap(last, wallMs()). */
  now(): Hlc;
  /** Advance on a remote op that is being applied. Never called for a held op. */
  observe(remote: Hlc): void;
  /** Forgets the last HLC: the next one starts at `wallMs`. Only for a new device id. */
  reset(wallMs: number): void;
  /** The last HLC issued or observed (seeded at startup). */
  last(): Hlc;
  /** Physical wall clock, epoch ms. Used for createdAt, isAheadOfLocal, usage timestamps and
   *  keeper windows. Never advances the HLC. */
  wallMs(): number;
  /** Cryptographically strong random bytes (UUIDv7 now; nonces later). */
  randomBytes(n: number): Uint8Array;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Rounded up: a wait must never read shorter than it is. */
function span(ms: number): string {
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.ceil(ms / HOUR_MS);
  if (hours < 48) return hours === 1 ? "1 hour" : `${hours} hours`;
  return `${Math.ceil(ms / DAY_MS)} days`;
}

/** What to do about a clock that is `aheadMs` behind the newest stored time. */
export function clockAdvice(aheadMs: number): string {
  // Writes start again once the difference is within the cap, not once it is gone.
  const waitMs = aheadMs - MAX_DRIFT_MS;
  const wait = waitMs < MINUTE_MS ? "less than a minute" : `about ${span(waitMs)}`;
  return (
    `This computer's clock is ${span(aheadMs)} behind the newest time Facta has stored, so Facta stopped writing. ` +
    "If the clock is wrong, set it right and try again. " +
    `If it is right, it was ahead before: writing works again by itself in ${wait}. ` +
    'If that is too long, run "facta device reset", which gives this device a new id.'
  );
}

export class ClockAheadError extends Error {
  /** How far the stored HLC is ahead of the wall clock, in ms. */
  readonly aheadMs: number;

  constructor(aheadMs: number) {
    super(clockAdvice(aheadMs));
    this.name = "ClockAheadError";
    this.aheadMs = aheadMs;
  }
}
