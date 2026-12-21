import { describe, expect, it } from "vitest";
import {
  DEFAULT_RRF_WEIGHTS,
  RRF_K,
  RRF_TEXT_WEIGHT,
  RRF_VECTOR_WEIGHT,
  rrfScore,
} from "../../../src/core/ranking/rrf.ts";

describe("rrfScore", () => {
  it("defaults come from the named constants", () => {
    expect(DEFAULT_RRF_WEIGHTS).toEqual({ vector: RRF_VECTOR_WEIGHT, text: RRF_TEXT_WEIGHT, k: RRF_K });
  });

  it.each([
    ["both ranks", 1, 3, RRF_VECTOR_WEIGHT / (RRF_K + 1) + RRF_TEXT_WEIGHT / (RRF_K + 3)],
    ["vector only", 2, null, RRF_VECTOR_WEIGHT / (RRF_K + 2)],
    ["text only", null, 5, RRF_TEXT_WEIGHT / (RRF_K + 5)],
    ["neither", null, null, 0],
  ] as const)("%s", (_name, v, t, expected) => {
    expect(rrfScore(v, t)).toBeCloseTo(expected, 12);
  });

  it("uses custom weights", () => {
    expect(rrfScore(1, 1, { vector: 1, text: 2, k: 10 })).toBeCloseTo(3 / 11, 12);
  });

  it("a better rank scores higher", () => {
    expect(rrfScore(1, null)).toBeGreaterThan(rrfScore(2, null));
  });

  it.each([0, -1, 0.5, 1.5, Number.NaN])("throws RangeError for rank %s", (bad) => {
    expect(() => rrfScore(bad, null)).toThrow(RangeError);
    expect(() => rrfScore(null, bad)).toThrow(RangeError);
  });
});
