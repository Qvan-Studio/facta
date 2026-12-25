import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HLC_MAX_COUNTER,
  HLC_ZERO,
  MAX_DRIFT_MS,
  compareHlc,
  decodeHlc,
  encodeHlc,
  hlcExceedsDriftCap,
  isAheadOfLocal,
  localSeed,
  nextHlc,
  observeHlc,
  type Hlc,
} from "../../src/core/hlc.ts";

const MAX_WALL_MS = 36 ** 9 - 1;
const WALL = 1_800_000_000_000;

const hlcArb = fc.record({
  wallMs: fc.integer({ min: 0, max: MAX_WALL_MS }),
  counter: fc.integer({ min: 0, max: HLC_MAX_COUNTER }),
});

function numericCompare(a: Hlc, b: Hlc): -1 | 0 | 1 {
  if (a.wallMs !== b.wallMs) return a.wallMs < b.wallMs ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  return 0;
}

function unwrap(result: ReturnType<typeof nextHlc>): Hlc {
  if (!result.ok) throw new Error("expected ok");
  return result.hlc;
}

describe("constants", () => {
  it("pins the drift cap and counter width", () => {
    expect(MAX_DRIFT_MS).toBe(300_000);
    expect(HLC_MAX_COUNTER).toBe(1_679_615);
    expect(HLC_ZERO).toEqual({ wallMs: 0, counter: 0 });
  });
});

describe("encodeHlc / decodeHlc", () => {
  it("encodes to fixed width lowercase base 36", () => {
    expect(encodeHlc({ wallMs: 0, counter: 0 })).toBe("000000000-0000");
    expect(encodeHlc({ wallMs: 35, counter: 36 })).toBe("00000000z-0010");
    expect(encodeHlc({ wallMs: MAX_WALL_MS, counter: HLC_MAX_COUNTER })).toBe("zzzzzzzzz-zzzz");
  });

  it("rejects out of range values", () => {
    expect(() => encodeHlc({ wallMs: -1, counter: 0 })).toThrow(RangeError);
    expect(() => encodeHlc({ wallMs: MAX_WALL_MS + 1, counter: 0 })).toThrow(RangeError);
    expect(() => encodeHlc({ wallMs: 1.5, counter: 0 })).toThrow(RangeError);
    expect(() => encodeHlc({ wallMs: Number.NaN, counter: 0 })).toThrow(RangeError);
    expect(() => encodeHlc({ wallMs: 0, counter: -1 })).toThrow(RangeError);
    expect(() => encodeHlc({ wallMs: 0, counter: HLC_MAX_COUNTER + 1 })).toThrow(RangeError);
  });

  it("rejects malformed strings", () => {
    for (const bad of ["", "000000000-000", "00000000A-0000", "000000000_0000", "000000000-0000 ", "0000000000-0000"]) {
      expect(() => decodeHlc(bad)).toThrow(RangeError);
    }
  });

  it("round-trips", async () => {
    await fc.assert(
      fc.property(hlcArb, (hlc) => {
        expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc);
      }),
    );
  });

  it("orders encoded strings exactly like (wallMs, counter) over 10,000 random pairs", async () => {
    await fc.assert(
      fc.property(hlcArb, hlcArb, (a, b) => {
        const s = encodeHlc(a);
        const t = encodeHlc(b);
        const stringOrder = s < t ? -1 : s > t ? 1 : 0;
        expect(stringOrder).toBe(numericCompare(a, b));
      }),
      { numRuns: 10_000 },
    );
  });
});

describe("compareHlc", () => {
  it("orders by wallMs then counter", () => {
    expect(compareHlc({ wallMs: 1, counter: 9 }, { wallMs: 2, counter: 0 })).toBe(-1);
    expect(compareHlc({ wallMs: 2, counter: 1 }, { wallMs: 2, counter: 0 })).toBe(1);
    expect(compareHlc({ wallMs: 2, counter: 1 }, { wallMs: 2, counter: 1 })).toBe(0);
  });
});

describe("isAheadOfLocal / hlcExceedsDriftCap", () => {
  const at = (offset: number): Hlc => ({ wallMs: WALL + offset, counter: 0 });

  it("treats exactly +300_000 as not ahead and +300_001 as ahead", () => {
    expect(isAheadOfLocal(at(300_000), WALL)).toBe(false);
    expect(isAheadOfLocal(at(300_001), WALL)).toBe(true);
    expect(isAheadOfLocal(at(-5), WALL)).toBe(false);
  });

  it("applies the same boundary to the stored HLC", () => {
    expect(hlcExceedsDriftCap(at(300_000), WALL)).toBe(false);
    expect(hlcExceedsDriftCap(at(300_001), WALL)).toBe(true);
  });

  it("ignores the counter", () => {
    expect(isAheadOfLocal({ wallMs: WALL + 300_000, counter: HLC_MAX_COUNTER }, WALL)).toBe(false);
  });
});

describe("nextHlc", () => {
  it("starts a fresh millisecond at counter 0 and ticks the counter within one", () => {
    expect(nextHlc({ wallMs: 10, counter: 3 }, 11)).toEqual({ ok: true, hlc: { wallMs: 11, counter: 0 } });
    expect(nextHlc({ wallMs: 10, counter: 3 }, 10)).toEqual({ ok: true, hlc: { wallMs: 10, counter: 4 } });
    expect(nextHlc({ wallMs: 10, counter: 3 }, 9)).toEqual({ ok: true, hlc: { wallMs: 10, counter: 4 } });
  });

  it("is strictly increasing for any wall readings, including a clock going backwards", async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 5_000 }), { minLength: 1, maxLength: 60 }), (readings) => {
        let last: Hlc = HLC_ZERO;
        for (const wallMs of readings) {
          const result = nextHlc(last, wallMs);
          if (!result.ok) throw new Error("unexpected drift-cap");
          expect(compareHlc(result.hlc, last)).toBe(1);
          expect(result.hlc.wallMs).toBeLessThanOrEqual(wallMs + MAX_DRIFT_MS);
          last = result.hlc;
        }
      }),
    );
  });

  it("refuses when the stored HLC is beyond the cap, at the boundary", () => {
    const ok = nextHlc({ wallMs: WALL + 300_000, counter: 0 }, WALL);
    expect(ok).toEqual({ ok: true, hlc: { wallMs: WALL + 300_000, counter: 1 } });
    expect(nextHlc({ wallMs: WALL + 300_001, counter: 0 }, WALL)).toEqual({
      ok: false,
      reason: "drift-cap",
      aheadMs: 300_001,
    });
  });

  it("never returns an HLC beyond wallMs + MAX_DRIFT_MS (property)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: HLC_MAX_COUNTER }),
        (wallMs, lastWall, counter) => {
          const result = nextHlc({ wallMs: lastWall, counter }, wallMs);
          if (result.ok) {
            expect(result.hlc.wallMs).toBeLessThanOrEqual(wallMs + MAX_DRIFT_MS);
          } else {
            expect(result.aheadMs).toBe(lastWall - wallMs);
            expect(result.aheadMs).toBeGreaterThan(MAX_DRIFT_MS);
          }
        },
      ),
    );
  });

  it("rolls the counter overflow into the next millisecond", () => {
    const result = nextHlc({ wallMs: 50, counter: HLC_MAX_COUNTER }, 50);
    expect(result).toEqual({ ok: true, hlc: { wallMs: 51, counter: 0 } });
  });

  it("fails with drift-cap when the overflow would cross the cap", () => {
    const edge = WALL + MAX_DRIFT_MS;
    expect(nextHlc({ wallMs: edge, counter: HLC_MAX_COUNTER - 1 }, WALL)).toEqual({
      ok: true,
      hlc: { wallMs: edge, counter: HLC_MAX_COUNTER },
    });
    expect(nextHlc({ wallMs: edge, counter: HLC_MAX_COUNTER }, WALL)).toEqual({
      ok: false,
      reason: "drift-cap",
      aheadMs: MAX_DRIFT_MS + 1, // how far the refused HLC would have been ahead
    });
  });

  it("does not mutate or alias its input", () => {
    const last = Object.freeze({ wallMs: 5, counter: 1 });
    const hlc = unwrap(nextHlc(last, 5));
    expect(hlc).not.toBe(last);
  });
});

describe("observeHlc", () => {
  it("follows the Kulkarni receive rule for each case", () => {
    // all three clocks tie on wallMs: max counter + 1
    expect(observeHlc({ wallMs: 10, counter: 2 }, { wallMs: 10, counter: 5 }, 10)).toEqual({ wallMs: 10, counter: 6 });
    // last alone is highest
    expect(observeHlc({ wallMs: 12, counter: 2 }, { wallMs: 10, counter: 9 }, 11)).toEqual({ wallMs: 12, counter: 3 });
    // remote alone is highest
    expect(observeHlc({ wallMs: 10, counter: 9 }, { wallMs: 12, counter: 4 }, 11)).toEqual({ wallMs: 12, counter: 5 });
    // physical clock alone is highest
    expect(observeHlc({ wallMs: 10, counter: 9 }, { wallMs: 11, counter: 4 }, 13)).toEqual({ wallMs: 13, counter: 0 });
  });

  it("returns an HLC greater than both inputs (property)", async () => {
    await fc.assert(
      fc.property(hlcArb, hlcArb, fc.integer({ min: 0, max: MAX_WALL_MS - MAX_DRIFT_MS }), (last, remote, wallMs) => {
        fc.pre(!isAheadOfLocal(remote, wallMs));
        const out = observeHlc(last, remote, wallMs);
        expect(compareHlc(out, last)).toBe(1);
        expect(compareHlc(out, remote)).toBe(1);
        expect(out.wallMs).toBeGreaterThanOrEqual(wallMs);
      }),
      { numRuns: 2_000 },
    );
  });

  it("throws RangeError for a held remote HLC, with the boundary at +300_001", () => {
    expect(() => observeHlc(HLC_ZERO, { wallMs: WALL + 300_001, counter: 0 }, WALL)).toThrow(RangeError);
    expect(() => observeHlc(HLC_ZERO, { wallMs: WALL + 300_001, counter: 0 }, WALL)).toThrow(/held/);
    expect(observeHlc(HLC_ZERO, { wallMs: WALL + 300_000, counter: 0 }, WALL)).toEqual({
      wallMs: WALL + 300_000,
      counter: 1,
    });
  });

  it("rolls the counter overflow into the next millisecond", () => {
    expect(observeHlc({ wallMs: 50, counter: HLC_MAX_COUNTER }, { wallMs: 40, counter: 0 }, 45)).toEqual({
      wallMs: 51,
      counter: 0,
    });
    expect(observeHlc({ wallMs: 40, counter: 0 }, { wallMs: 50, counter: HLC_MAX_COUNTER }, 45)).toEqual({
      wallMs: 51,
      counter: 0,
    });
  });

  // The spec gives observeHlc no failure channel, so at the drift edge the overflow carry may end
  // one millisecond past wallMs + MAX_DRIFT_MS. It is still greater than both inputs. Only
  // nextHlc (local writes) enforces the cap on what a device emits.
  it("still returns a greater HLC when overflow at the drift edge carries past the cap", () => {
    const edge = WALL + MAX_DRIFT_MS;
    const last = { wallMs: edge, counter: HLC_MAX_COUNTER };
    const remote = { wallMs: edge, counter: 0 };
    const out = observeHlc(last, remote, WALL);
    expect(out).toEqual({ wallMs: edge + 1, counter: 0 });
    expect(compareHlc(out, last)).toBe(1);
    expect(compareHlc(out, remote)).toBe(1);
  });

  it("does not alias its inputs", () => {
    const last = Object.freeze({ wallMs: 5, counter: 1 });
    const remote = Object.freeze({ wallMs: 5, counter: 1 });
    const out = observeHlc(last, remote, 5);
    expect(out).not.toBe(last);
    expect(out).not.toBe(remote);
  });
});

describe("localSeed", () => {
  const at = (wallMs: number, counter = 0) => encodeHlc({ wallMs, counter });
  const AHEAD = WALL + MAX_DRIFT_MS + 1;

  it("counts this device's own latest HLC however far ahead it is", () => {
    expect(localSeed({ me: at(AHEAD), peer: at(WALL) }, "me", WALL)).toEqual({ wallMs: AHEAD, counter: 0 });
  });

  it("ignores another id's HLC beyond the drift cap", () => {
    expect(localSeed({ me: at(WALL - 5), old: at(AHEAD) }, "me", WALL)).toEqual({ wallMs: WALL - 5, counter: 0 });
  });

  it("counts another id's HLC within the cap", () => {
    const edge = WALL + MAX_DRIFT_MS;
    expect(localSeed({ me: at(WALL), peer: at(edge, 3) }, "me", WALL)).toEqual({ wallMs: edge, counter: 3 });
  });

  it("is HLC_ZERO for an empty log", () => {
    expect(localSeed({}, "me", WALL)).toEqual(HLC_ZERO);
  });
});
