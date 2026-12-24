/** Hybrid logical clock: pure functions only. Time comes in as an argument (see `Clock`). */

export const MAX_DRIFT_MS = 300_000; // 5 minutes (docs/design.md, "Clock skew")
export const HLC_MAX_COUNTER = 36 ** 4 - 1; // 1_679_615, fits 4 base-36 chars
const HLC_MAX_WALL_MS = 36 ** 9 - 1; // fits 9 base-36 chars (year 5138)

export interface Hlc {
  readonly wallMs: number;
  readonly counter: number;
}

/** wallMs.toString(36).padStart(9,'0') + '-' + counter.toString(36).padStart(4,'0').
 *  Fixed width + lowercase base 36 => string order equals HLC order. */
export type HlcString = string;

export const HLC_ZERO: Hlc = Object.freeze({ wallMs: 0, counter: 0 });

const HLC_STRING_PATTERN = /^[0-9a-z]{9}-[0-9a-z]{4}$/;

function isIntegerIn(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

export function encodeHlc(hlc: Hlc): HlcString {
  if (!isIntegerIn(hlc.wallMs, HLC_MAX_WALL_MS)) {
    throw new RangeError(`encodeHlc: wallMs out of range: ${hlc.wallMs}`);
  }
  if (!isIntegerIn(hlc.counter, HLC_MAX_COUNTER)) {
    throw new RangeError(`encodeHlc: counter out of range: ${hlc.counter}`);
  }
  return `${hlc.wallMs.toString(36).padStart(9, "0")}-${hlc.counter.toString(36).padStart(4, "0")}`;
}

export function decodeHlc(s: HlcString): Hlc {
  if (!HLC_STRING_PATTERN.test(s)) {
    throw new RangeError("decodeHlc: not a 9+4 character base-36 HLC string");
  }
  return { wallMs: Number.parseInt(s.slice(0, 9), 36), counter: Number.parseInt(s.slice(10), 36) };
}

export function compareHlc(a: Hlc, b: Hlc): -1 | 0 | 1 {
  if (a.wallMs !== b.wallMs) return a.wallMs < b.wallMs ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  return 0;
}

/** Hold predicate for a received op: an op exactly MAX_DRIFT_MS ahead is NOT held. */
export function isAheadOfLocal(remote: Hlc, wallMs: number): boolean {
  return remote.wallMs > wallMs + MAX_DRIFT_MS;
}

/** "Stop writing" rule: the stored HLC is already beyond the cap. */
export function hlcExceedsDriftCap(stored: Hlc, wallMs: number): boolean {
  return stored.wallMs > wallMs + MAX_DRIFT_MS;
}

/** The HLC after `wallMs` and `counter`, rolling a counter overflow into the next millisecond. */
function carry(wallMs: number, counter: number): Hlc {
  return counter > HLC_MAX_COUNTER ? { wallMs: wallMs + 1, counter: 0 } : { wallMs, counter };
}

export type NextHlcResult =
  | { readonly ok: true; readonly hlc: Hlc }
  | { readonly ok: false; readonly reason: "drift-cap"; readonly aheadMs: number };

/** Local event. */
export function nextHlc(last: Hlc, wallMs: number): NextHlcResult {
  if (hlcExceedsDriftCap(last, wallMs)) {
    return { ok: false, reason: "drift-cap", aheadMs: last.wallMs - wallMs };
  }
  const hlc = wallMs > last.wallMs ? { wallMs, counter: 0 } : carry(last.wallMs, last.counter + 1);
  if (hlcExceedsDriftCap(hlc, wallMs)) {
    return { ok: false, reason: "drift-cap", aheadMs: hlc.wallMs - wallMs };
  }
  return { ok: true, hlc };
}

/** Remote op being APPLIED (never one that is held). Returns the new `last`. */
export function observeHlc(last: Hlc, remote: Hlc, wallMs: number): Hlc {
  if (isAheadOfLocal(remote, wallMs)) {
    throw new RangeError("observeHlc: remote HLC is held (ahead of local clock)");
  }
  const w = Math.max(last.wallMs, remote.wallMs, wallMs);
  const fromLast = w === last.wallMs;
  const fromRemote = w === remote.wallMs;
  if (fromLast && fromRemote) return carry(w, Math.max(last.counter, remote.counter) + 1);
  if (fromLast) return carry(w, last.counter + 1);
  if (fromRemote) return carry(w, remote.counter + 1);
  return { wallMs: w, counter: 0 };
}

/** The highest HLC of a frontier (max HLC per device), for seeding a clock; HLC_ZERO when empty. */
export function latestHlc(frontier: Readonly<Record<string, HlcString>>): Hlc {
  return Object.values(frontier).reduce<Hlc>((best, encoded) => {
    const hlc = decodeHlc(encoded);
    return compareHlc(hlc, best) > 0 ? hlc : best;
  }, HLC_ZERO);
}

/** Where a clock starts: this device's own latest HLC always counts, another id's only within the drift cap. */
export function localSeed(frontier: Readonly<Record<string, HlcString>>, deviceId: string, wallMs: number): Hlc {
  const counted = Object.entries(frontier).filter(([id, hlc]) => id === deviceId || !isAheadOfLocal(decodeHlc(hlc), wallMs));
  return latestHlc(Object.fromEntries(counted));
}
