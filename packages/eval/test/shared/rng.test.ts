import { describe, expect, it } from "vitest";
import { mulberry32 } from "../../src/shared/rng.ts";

describe("mulberry32", () => {
  it("gives the known outputs for seed 1", () => {
    const next = mulberry32(1);
    expect([next(), next(), next()]).toEqual([0.6270739405881613, 0.002735721180215478, 0.5274470399599522]);
  });

  it("repeats the same sequence for the same seed", () => {
    const a = mulberry32(20261215);
    const b = mulberry32(20261215);
    expect(Array.from({ length: 5 }, a)).toEqual(Array.from({ length: 5 }, b));
  });

  it("returns floats in [0, 1)", () => {
    const next = mulberry32(7);
    for (let i = 0; i < 1000; i += 1) {
      const x = next();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});
