import { HLC_ZERO, nextHlc, observeHlc, type Hlc } from "../../core/hlc.ts";
import { ClockAheadError, type Clock } from "../../core/ports/clock.ts";

export interface SystemClockOptions {
  /** The highest HLC in the op log (`store.ops.frontier()`); default HLC_ZERO. */
  seed?: Hlc;
  /** Physical wall clock in epoch ms; default `Date.now`. */
  physicalMs?: () => number;
  /** Cryptographically strong bytes; default `crypto.getRandomValues`. */
  randomBytes?: (n: number) => Uint8Array;
}

/** The production Clock: the core's HLC rules over the machine's wall clock. */
export function createSystemClock(options: SystemClockOptions = {}): Clock {
  const physicalMs = options.physicalMs ?? Date.now;
  const randomBytes = options.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  let last: Hlc = options.seed ?? HLC_ZERO;
  return {
    now() {
      const result = nextHlc(last, physicalMs());
      if (!result.ok) throw new ClockAheadError(result.aheadMs);
      last = result.hlc;
      return result.hlc;
    },
    reset(wallMs) {
      last = { wallMs, counter: 0 };
    },
    observe(remote) {
      last = observeHlc(last, remote, physicalMs());
    },
    last: () => last,
    wallMs: physicalMs,
    randomBytes,
  };
}
