import type { Hlc } from "../core/hlc.ts";
import type { Clock } from "../core/ports/clock.ts";

/* For ops that must sort at a chosen place in the log, not at "now". */

/** `clock`, but `now()` gives `from`, then the same wallMs with a rising counter. */
export function stampingFrom(clock: Clock, from: Hlc): Clock {
  let counter = from.counter;
  return {
    now: () => ({ wallMs: from.wallMs, counter: counter++ }),
    observe: (remote) => clock.observe(remote),
    reset: (wallMs) => clock.reset(wallMs),
    last: () => clock.last(),
    wallMs: () => clock.wallMs(),
    randomBytes: (n) => clock.randomBytes(n),
  };
}
