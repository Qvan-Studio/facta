/*
 * How long to wait after a failed sync cycle: full jitter over an exponential ceiling, so many
 * devices do not retry in lockstep after a relay restart. Randomness is passed in.
 */

const BASE_MS = 5_000;
const CAP_MS = 900_000;

/** `failures` >= 1; `random01` in [0, 1). Never less than what the relay asked for. */
export function nextDelayMs(failures: number, random01: number, retryAfterMs?: number): number {
  const ceiling = Math.min(CAP_MS, BASE_MS * 2 ** (failures - 1));
  return Math.max(retryAfterMs ?? 0, Math.floor(random01 * ceiling));
}
