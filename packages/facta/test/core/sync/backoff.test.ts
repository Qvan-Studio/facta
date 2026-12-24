import { describe, expect, it } from "vitest";
import { nextDelayMs } from "../../../src/core/sync/backoff.ts";

describe("nextDelayMs", () => {
  const top = 0.999999;

  it("doubles a 5 s base per failure and caps at 15 minutes (full jitter)", () => {
    expect(nextDelayMs(1, top)).toBe(4_999);
    expect(nextDelayMs(2, top)).toBe(9_999);
    expect(nextDelayMs(3, top)).toBe(19_999);
    expect(nextDelayMs(40, top)).toBe(899_999);
  });

  it("scales with the random draw, down to zero", () => {
    expect(nextDelayMs(3, 0.5)).toBe(10_000);
    expect(nextDelayMs(3, 0)).toBe(0);
  });

  it("waits at least retryAfterMs, and keeps a longer backoff", () => {
    expect(nextDelayMs(1, 0, 60_000)).toBe(60_000);
    expect(nextDelayMs(10, top, 1_000)).toBe(899_999);
  });
});
