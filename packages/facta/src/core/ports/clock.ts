import type { Hlc } from "../hlc.ts";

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

export class ClockAheadError extends Error {
  /** How far the stored HLC is ahead of the wall clock, in ms. */
  readonly aheadMs: number;

  constructor(aheadMs: number) {
    super(
      `This device's clock is ${aheadMs} ms behind its stored HLC, beyond the 5 minute cap, so it ` +
        "stopped writing. Run `facta device reset` to retire this device id and enroll a new one.",
    );
    this.name = "ClockAheadError";
    this.aheadMs = aheadMs;
  }
}
