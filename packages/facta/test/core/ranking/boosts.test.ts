import { describe, expect, it } from "vitest";
import {
  DEFAULT_RECENCY,
  PIN_BOOST,
  RECENCY_HALF_LIFE_DAYS,
  RECENCY_MIN_FACTOR,
  SCOPE_BOOST,
  pinFactor,
  recencyFactor,
  scopeFactor,
} from "../../../src/core/ranking/boosts.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

describe("scopeFactor", () => {
  it.each([
    ["repo equals current", "repo:acme/widgets", "repo:acme/widgets", SCOPE_BOOST],
    ["repo differs from current", "repo:acme/other", "repo:acme/widgets", 1],
    ["global while in a repo", "global", "repo:acme/widgets", 1],
    ["global while current is global", "global", "global", 1],
    ["current scope unknown", "repo:acme/widgets", null, 1],
  ] as const)("%s", (_name, scope, current, expected) => {
    expect(scopeFactor(scope, current)).toBe(expected);
  });
});

describe("pinFactor", () => {
  it("boosts pinned only", () => {
    expect(pinFactor(true)).toBe(PIN_BOOST);
    expect(pinFactor(false)).toBe(1);
  });
});

describe("recencyFactor", () => {
  it("defaults come from the named constants", () => {
    expect(DEFAULT_RECENCY).toEqual({ halfLifeDays: RECENCY_HALF_LIFE_DAYS, minFactor: RECENCY_MIN_FACTOR });
  });

  it.each([
    ["age 0", 0, 1],
    ["one half-life", RECENCY_HALF_LIFE_DAYS, RECENCY_MIN_FACTOR + (1 - RECENCY_MIN_FACTOR) * 0.5],
    ["ten half-lives", RECENCY_HALF_LIFE_DAYS * 10, RECENCY_MIN_FACTOR + (1 - RECENCY_MIN_FACTOR) / 1024],
    ["future timestamp counts as age 0", -5, 1],
  ] as const)("%s", (_name, ageDays, expected) => {
    expect(recencyFactor(NOW - ageDays * DAY, NOW)).toBeCloseTo(expected, 12);
  });

  it("is never below the minimum factor", () => {
    expect(recencyFactor(0, NOW)).toBeGreaterThanOrEqual(RECENCY_MIN_FACTOR);
  });

  it("accepts custom options", () => {
    expect(recencyFactor(NOW - 7 * DAY, NOW, { halfLifeDays: 7, minFactor: 0 })).toBeCloseTo(0.5, 12);
  });

  it.each([
    ["zero half-life", { halfLifeDays: 0, minFactor: 0.5 }],
    ["negative half-life", { halfLifeDays: -1, minFactor: 0.5 }],
    ["minFactor below 0", { halfLifeDays: 30, minFactor: -0.1 }],
    ["minFactor above 1", { halfLifeDays: 30, minFactor: 1.1 }],
    ["NaN minFactor", { halfLifeDays: 30, minFactor: Number.NaN }],
  ])("throws RangeError for %s", (_name, options) => {
    expect(() => recencyFactor(NOW, NOW, options)).toThrow(RangeError);
  });
});
