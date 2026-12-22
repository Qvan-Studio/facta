import { describe, expect, it } from "vitest";
import { chooseFloor, floorAfterRanking, trueAndCoincidental } from "../../src/calibrate/min-vector.ts";

const evaluate = (keeps: (floor: number) => boolean) => (floor: number) =>
  floor === -1 || keeps(floor) ? { recallAt5: 0.7, mrr: 0.5 } : { recallAt5: 0.7, mrr: 0.5 - 1e-9 };

describe("chooseFloor", () => {
  it("is the largest grid value that keeps recall@5 and MRR exactly", () => {
    expect(chooseFloor(evaluate((f) => f <= 0.62))).toBe(0.62);
  });

  it("looks at every value, not only up to the first loss", () => {
    expect(chooseFloor(evaluate((f) => f <= 0.4 || f === 0.71))).toBe(0.71);
  });

  it("stops at the top of the grid", () => {
    expect(chooseFloor(evaluate(() => true))).toBe(0.9);
  });

  it("throws when even the lowest value costs recall", () => {
    expect(() => chooseFloor(evaluate(() => false))).toThrow(/0\.3/);
  });
});

describe("floorAfterRanking", () => {
  it("keeps the chosen floor when the new ranking does not lose recall with it", () => {
    expect(floorAfterRanking(0.5, evaluate(() => true))).toBe(0.5);
  });

  it("only ever lowers it", () => {
    expect(floorAfterRanking(0.5, evaluate((f) => f <= 0.44 || f > 0.6))).toBe(0.44);
  });
});

describe("trueAndCoincidental", () => {
  const nearest = [{ id: "a", similarity: 0.8 }, { id: "rel", similarity: 0.7 }, { id: "b", similarity: 0.6 }];

  it("takes a relevant memory's similarity from the results, else from its vector", () => {
    const result = trueAndCoincidental({
      vector: new Float32Array([1, 0]),
      relevant: new Set(["rel", "far"]),
      nearest,
      relevantVectors: new Map([["far", new Float32Array([0.25, 0])]]),
    });
    expect(result).toEqual({ trueSims: [0.7, 0.25], coincidental: [0.8, 0.6], outside: 1 });
  });

  it("keeps the top 20 that are not relevant", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, similarity: 0.9 - i / 100 }));
    const result = trueAndCoincidental({ vector: new Float32Array(1), relevant: new Set(["n0"]), nearest: many, relevantVectors: new Map() });
    expect(result.coincidental).toHaveLength(20);
    expect(result.coincidental[0]).toBeCloseTo(0.89);
  });

  it("never leaves a relevant memory out silently", () => {
    expect(() => trueAndCoincidental({ vector: new Float32Array(1), relevant: new Set(["gone"]), nearest: [], relevantVectors: new Map() })).toThrow(/gone/);
  });
});
