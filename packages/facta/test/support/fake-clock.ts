import { HLC_ZERO, nextHlc, observeHlc, type Hlc } from "../../src/core/hlc.ts";
import { ClockAheadError, type Clock } from "../../src/core/ports/clock.ts";

/** mulberry32: a tiny seeded PRNG, so randomBytes is deterministic in tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Clock. Runs the production HLC rules (`nextHlc`, `observeHlc`). */
export class FakeClock implements Clock {
  private currentWallMs: number;
  private lastHlc: Hlc = HLC_ZERO;
  private readonly random: () => number;

  constructor(startWallMs: number, seed = 1) {
    this.currentWallMs = startWallMs;
    this.random = mulberry32(seed);
  }

  setWallMs(ms: number): void {
    this.currentWallMs = ms;
  }

  advance(ms: number): void {
    this.currentWallMs += ms;
  }

  now(): Hlc {
    const result = nextHlc(this.lastHlc, this.currentWallMs);
    if (!result.ok) throw new ClockAheadError(result.aheadMs);
    this.lastHlc = result.hlc;
    return result.hlc;
  }

  reset(wallMs: number): void {
    this.lastHlc = { wallMs, counter: 0 };
  }

  observe(remote: Hlc): void {
    this.lastHlc = observeHlc(this.lastHlc, remote, this.currentWallMs);
  }

  last(): Hlc {
    return this.lastHlc;
  }

  wallMs(): number {
    return this.currentWallMs;
  }

  randomBytes(n: number): Uint8Array {
    return Uint8Array.from({ length: n }, () => Math.floor(this.random() * 256));
  }
}
