import { describe, expect, it } from "vitest";
import { parseRetryAfter } from "../../../src/adapters/transport-http/retry-after.ts";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

describe("parseRetryAfter", () => {
  it.each([
    ["30", 30_000],
    ["1", 1000],
    ["0", 1000], // clamped up
    ["999999", 3_600_000], // clamped down
    [new Date(NOW + 90_000).toUTCString(), 90_000],
    [new Date(NOW - 90_000).toUTCString(), 1000],
    [new Date(NOW + 86_400_000).toUTCString(), 3_600_000],
  ])("reads %s", (value, expected) => {
    expect(parseRetryAfter(value, NOW)).toBe(expected);
  });

  it.each([null, "", "soon", "-5", "1.5", "2026-01-01"])("ignores %s", (value) => {
    expect(parseRetryAfter(value, NOW)).toBeUndefined();
  });
});
