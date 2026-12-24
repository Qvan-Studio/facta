import { describe, expect, it } from "vitest";
import { compareHlc, HLC_ZERO, MAX_DRIFT_MS } from "../../../src/core/hlc.ts";
import { ClockAheadError } from "../../../src/core/ports/clock.ts";
import { createSystemClock } from "../../../src/adapters/clock-system/index.ts";

function clockAt(start: number, seed = HLC_ZERO) {
  const wall = { ms: start };
  const clock = createSystemClock({ seed, physicalMs: () => wall.ms });
  return { clock, wall };
}

describe("createSystemClock", () => {
  it("starts at the seed (HLC_ZERO by default)", () => {
    expect(clockAt(1000).clock.last()).toEqual(HLC_ZERO);
    expect(clockAt(1000, { wallMs: 900, counter: 3 }).clock.last()).toEqual({ wallMs: 900, counter: 3 });
  });

  it("now() takes the wall time with counter 0, then bumps the counter within a millisecond", () => {
    const { clock } = clockAt(1000);
    expect(clock.now()).toEqual({ wallMs: 1000, counter: 0 });
    expect(clock.now()).toEqual({ wallMs: 1000, counter: 1 });
    expect(clock.last()).toEqual({ wallMs: 1000, counter: 1 });
  });

  it("is strictly increasing when the wall clock goes backwards", () => {
    const { clock, wall } = clockAt(5000);
    const a = clock.now();
    wall.ms = 4000;
    const b = clock.now();
    wall.ms = 6000;
    const c = clock.now();
    expect(compareHlc(a, b)).toBe(-1);
    expect(compareHlc(b, c)).toBe(-1);
  });

  it("continues from a seed ahead of the wall clock but within the cap", () => {
    const { clock } = clockAt(1000, { wallMs: 1000 + MAX_DRIFT_MS, counter: 0 });
    expect(clock.now()).toEqual({ wallMs: 1000 + MAX_DRIFT_MS, counter: 1 });
  });

  it("throws ClockAheadError past the drift cap and does not move last()", () => {
    const seed = { wallMs: 1000 + MAX_DRIFT_MS + 1, counter: 0 };
    const { clock } = clockAt(1000, seed);
    expect(() => clock.now()).toThrow(ClockAheadError);
    try {
      clock.now();
    } catch (error) {
      expect((error as ClockAheadError).aheadMs).toBe(MAX_DRIFT_MS + 1);
    }
    expect(clock.last()).toEqual(seed);
  });

  it("observe() merges a remote HLC, and now() then follows it", () => {
    const { clock } = clockAt(1000);
    clock.observe({ wallMs: 2000, counter: 5 });
    expect(clock.last()).toEqual({ wallMs: 2000, counter: 6 });
    expect(clock.now()).toEqual({ wallMs: 2000, counter: 7 });
  });

  it("observe() refuses a held remote HLC", () => {
    const { clock } = clockAt(1000);
    expect(() => clock.observe({ wallMs: 1000 + MAX_DRIFT_MS + 1, counter: 0 })).toThrow(RangeError);
  });

  it("reset() starts again at the given wall time, also from beyond the drift cap", () => {
    const { clock } = clockAt(1000, { wallMs: 1000 + MAX_DRIFT_MS + 1, counter: 4 });
    expect(() => clock.now()).toThrow(ClockAheadError);

    clock.reset(1000);

    expect(clock.last()).toEqual({ wallMs: 1000, counter: 0 });
    expect(clock.now()).toEqual({ wallMs: 1000, counter: 1 });
  });

  it("wallMs() reads the physical clock and never advances the HLC", () => {
    const { clock, wall } = clockAt(1000);
    wall.ms = 7777;
    expect(clock.wallMs()).toBe(7777);
    expect(clock.last()).toEqual(HLC_ZERO);
  });

  it("randomBytes() uses the injected source, and crypto by default", () => {
    const injected = createSystemClock({ randomBytes: (n) => new Uint8Array(n).fill(7) });
    expect(Array.from(injected.randomBytes(3))).toEqual([7, 7, 7]);
    const real = createSystemClock();
    expect(real.randomBytes(16)).toHaveLength(16);
    expect(real.randomBytes(16)).not.toEqual(real.randomBytes(16));
  });

  it("uses Date.now by default", () => {
    const before = Date.now();
    const wall = createSystemClock().wallMs();
    expect(wall).toBeGreaterThanOrEqual(before);
    expect(wall).toBeLessThanOrEqual(Date.now());
  });
});
