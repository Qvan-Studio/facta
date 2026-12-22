import { describe, expect, it } from "vitest";
import { percentile, summarizeLatencies } from "../../src/bench/percentile.ts";

const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1);

describe("summarizeLatencies", () => {
  it("uses nearest-rank percentiles over 1..100", () => {
    expect(summarizeLatencies(oneToHundred)).toEqual({
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
      maxMs: 100,
      samples: 100,
    });
  });

  it("gives the single sample for every percentile", () => {
    expect(summarizeLatencies([7])).toEqual({ p50Ms: 7, p95Ms: 7, p99Ms: 7, maxMs: 7, samples: 1 });
  });

  it("does not mutate its input", () => {
    const input = [3, 1, 2];
    summarizeLatencies(input);
    expect(input).toEqual([3, 1, 2]);
  });

  it("throws on empty input", () => {
    expect(() => summarizeLatencies([])).toThrow();
    expect(() => percentile([], 50)).toThrow();
  });
});
