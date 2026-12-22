import { describe, expect, it } from "vitest";
import { countNear, gridRange, histogram, percentiles } from "../../src/calibrate/stats.ts";

describe("gridRange", () => {
  it("has exact decimal values, both ends included", () => {
    const grid = gridRange(0.3, 0.9, 0.01);
    expect(grid).toHaveLength(61);
    expect([grid[0], grid[25], grid.at(-1)]).toEqual([0.3, 0.55, 0.9]);
    expect(gridRange(0, 0.1, 0.005)).toContain(0.035);
  });
});

describe("histogram", () => {
  it("counts into half-open bins, keeping values outside the edges in the end bins", () => {
    expect(histogram([-0.2, 0, 0.49, 0.5, 1, 1.0000001], [0, 0.5, 1])).toEqual([3, 3]);
  });
});

describe("countNear", () => {
  it("counts values within 0.002 of the threshold, both sides, boundary included", () => {
    expect(countNear([0.55, 0.552, 0.548, 0.5521, 0.5479], 0.55)).toBe(3);
  });
});

describe("percentiles", () => {
  it("is nearest rank at the seven recorded points", () => {
    const values = Array.from({ length: 100 }, (_, i) => (i + 1) / 100);
    expect(percentiles(values)).toEqual({ p1: 0.01, p5: 0.05, p25: 0.25, p50: 0.5, p75: 0.75, p95: 0.95, p99: 0.99 });
  });
});
