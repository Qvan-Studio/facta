import { describe, expect, it } from "vitest";
import { MAX_DRIFT_MS, compareHlc, decodeHlc, encodeHlc } from "../../../src/core/hlc.ts";
import { ClockAheadError, type Clock } from "../../../src/core/ports/clock.ts";
import { FakeClock } from "../../support/fake-clock.ts";

const START = 1_800_000_000_000;

describe("ClockAheadError", () => {
  it("is an Error carrying aheadMs and telling the user how to recover", () => {
    const err = new ClockAheadError(300_001);
    expect(err).toBeInstanceOf(Error);
    expect(err.aheadMs).toBe(300_001);
    expect(err.name).toBe("ClockAheadError");
    expect(err.message).toContain("facta device reset");
  });
});

describe("FakeClock (the test Clock)", () => {
  it("issues strictly increasing HLCs, even when the wall clock goes backwards", () => {
    const clock: Clock = new FakeClock(START);
    const a = clock.now();
    (clock as FakeClock).setWallMs(START - 10_000);
    const b = clock.now();
    expect(compareHlc(b, a)).toBe(1);
    expect(clock.last()).toEqual(b);
  });

  it("observe advances last past a remote HLC, and advance moves the wall clock", () => {
    const clock = new FakeClock(START);
    clock.advance(1_000);
    expect(clock.wallMs()).toBe(START + 1_000);
    clock.observe({ wallMs: START + 60_000, counter: 4 });
    expect(clock.last()).toEqual({ wallMs: START + 60_000, counter: 5 });
  });

  it("refuses to observe a held remote HLC and leaves last unchanged", () => {
    const clock = new FakeClock(START);
    const before = clock.last();
    expect(() => clock.observe({ wallMs: START + MAX_DRIFT_MS + 1, counter: 0 })).toThrow(RangeError);
    expect(clock.last()).toEqual(before);
  });

  it("throws ClockAheadError once the stored HLC is beyond the cap", () => {
    const clock = new FakeClock(START);
    clock.observe({ wallMs: START + MAX_DRIFT_MS, counter: 0 });
    clock.setWallMs(START - 1);
    expect(() => clock.now()).toThrow(ClockAheadError);
    try {
      clock.now();
    } catch (err) {
      expect((err as ClockAheadError).aheadMs).toBe(MAX_DRIFT_MS + 1);
    }
  });

  it("gives deterministic random bytes per seed and different bytes per seed", () => {
    const a = new FakeClock(START, 7).randomBytes(10);
    expect(a).toBeInstanceOf(Uint8Array);
    expect(a.length).toBe(10);
    expect(new FakeClock(START, 7).randomBytes(10)).toEqual(a);
    expect(new FakeClock(START, 8).randomBytes(10)).not.toEqual(a);
    const clock = new FakeClock(START, 7);
    expect(clock.randomBytes(10)).not.toEqual(clock.randomBytes(10));
  });

  it("reset forgets the last HLC, so a clock that was beyond the cap writes again", () => {
    const clock = new FakeClock(START);
    clock.observe({ wallMs: START + MAX_DRIFT_MS, counter: 0 });
    clock.setWallMs(START - 60_000);
    expect(() => clock.now()).toThrow(ClockAheadError);

    clock.reset(clock.wallMs());

    expect(clock.last()).toEqual({ wallMs: START - 60_000, counter: 0 });
    expect(clock.now()).toEqual({ wallMs: START - 60_000, counter: 1 });
  });

  it("starts from HLC zero, which encodes and decodes", () => {
    expect(decodeHlc(encodeHlc(new FakeClock(START).last()))).toEqual({ wallMs: 0, counter: 0 });
  });
});
