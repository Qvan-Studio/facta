import { describe, expect, it } from "vitest";
import { MAX_DRIFT_MS, compareHlc, decodeHlc, encodeHlc } from "../../../src/core/hlc.ts";
import { ClockAheadError, clockAdvice, type Clock } from "../../../src/core/ports/clock.ts";
import { FakeClock } from "../../support/fake-clock.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The advice for a clock that may write again after `waitMs`. */
const afterWait = (waitMs: number): string => clockAdvice(MAX_DRIFT_MS + waitMs);

describe("clockAdvice", () => {
  it("says what is wrong, how long to wait, and names the reset last", () => {
    expect(clockAdvice(600_000)).toBe(
      "This computer's clock is 10 min behind the newest time Facta has stored, so Facta stopped writing. " +
        "If the clock is wrong, set it right and try again. If it is right, it was ahead before: " +
        "writing works again by itself in about 5 min. If that is too long, " +
        'run "facta device reset", which gives this device a new id.',
    );
  });

  it("says less than a minute, without 'about', for a shorter wait", () => {
    expect(clockAdvice(300_001)).toContain("clock is 6 min behind");
    expect(clockAdvice(300_001)).toContain("by itself in less than a minute.");
    expect(afterWait(MIN - 1)).toContain("by itself in less than a minute.");
  });

  it.each([
    ["1 min", MIN],
    ["2 min", MIN + 1],
    ["59 min", 59 * MIN],
    ["1 hour", 59 * MIN + 1],
    ["1 hour", HOUR],
    ["2 hours", HOUR + 1],
    ["7 hours", 7 * HOUR],
    ["47 hours", 47 * HOUR],
    ["2 days", 47 * HOUR + 1],
    ["2 days", 2 * DAY],
    ["3 days", 2 * DAY + 1],
    ["30 days", 30 * DAY],
  ])("rounds the wait up to %s for %i ms", (text, waitMs) => {
    expect(afterWait(waitMs)).toContain(`by itself in about ${text}.`);
  });

  it("gives the difference in the same units", () => {
    expect(clockAdvice(7 * HOUR)).toContain("clock is 7 hours behind");
    expect(clockAdvice(30 * DAY)).toContain("clock is 30 days behind");
  });

  it("never counts in milliseconds", () => {
    for (const aheadMs of [300_001, 600_000, 7 * HOUR + 1, 30 * DAY]) expect(clockAdvice(aheadMs)).not.toMatch(/ms\b/);
  });
});

describe("ClockAheadError", () => {
  it("is an Error carrying aheadMs and telling the user how to recover", () => {
    const err = new ClockAheadError(300_001);
    expect(err).toBeInstanceOf(Error);
    expect(err.aheadMs).toBe(300_001);
    expect(err.name).toBe("ClockAheadError");
    expect(err.message).toBe(clockAdvice(300_001));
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
