import { HLC_ZERO, nextHlc, observeHlc, type Hlc } from "../core/hlc.ts";
import { ClockAheadError, type Clock } from "../core/ports/clock.ts";

const START_MS = Date.UTC(2020, 0, 1);
const RANDOM_SEED = 20_261_215;

/** A copy of the eval package's mulberry32, which core and app may not import. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A deterministic Clock for the eval and bench: version ids, and therefore tie-breaks, are the
 * same on every run. Wall time starts at 2020-01-01 and advances 1 ms per call. Never use it in
 * production: its random bytes are predictable.
 */
export function createEvalClock(): Clock {
  const random = mulberry32(RANDOM_SEED);
  let wall = START_MS;
  let last: Hlc = HLC_ZERO;
  const wallMs = (): number => wall++;
  return {
    now() {
      const result = nextHlc(last, wallMs());
      if (!result.ok) throw new ClockAheadError(result.aheadMs);
      last = result.hlc;
      return result.hlc;
    },
    reset(wallMs) {
      last = { wallMs, counter: 0 };
    },
    observe(remote) {
      last = observeHlc(last, remote, wallMs());
    },
    last: () => last,
    wallMs,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256)),
  };
}
