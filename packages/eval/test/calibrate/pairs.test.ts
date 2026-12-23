import { describe, expect, it } from "vitest";
import type { Pair, PairLabel } from "../../src/calibrate/pair-set.ts";
import { dedupThreshold, pairsSection, relatedThreshold, scorePairs, type ScoredPair } from "../../src/calibrate/pairs.ts";

const scored = (label: PairLabel, ...similarities: number[]): ScoredPair[] => similarities.map((similarity) => ({ label, similarity }));

describe("dedupThreshold", () => {
  it.each([
    ["conflict", 0.9312, 0.935],
    ["related", 0.941, 0.945],
    ["unrelated", 0.935, 0.94], // on a grid point: strictly greater
  ] as const)("is the first 0.005 grid value above the highest non-duplicate (%s at %f)", (label, highest, expected) => {
    expect(dedupThreshold([...scored("duplicate", 0.999, 0.6), ...scored("unrelated", 0.4), ...scored(label, highest)])).toBe(expected);
  });

  it("fails, instead of looping, when there is no pair that must not be merged", () => {
    expect(() => dedupThreshold(scored("duplicate", 0.9))).toThrow(/not be merged/);
  });

  it("reports 1 when a non-duplicate is nearly identical, rather than hiding it", () => {
    expect(dedupThreshold(scored("conflict", 0.9981))).toBe(1);
  });
});

describe("relatedThreshold", () => {
  it("maximizes F1 of the three related labels against unrelated", () => {
    const pairs = [...scored("duplicate", 0.9), ...scored("conflict", 0.9), ...scored("related", 0.62), ...scored("unrelated", 0.615, 0.3)];
    expect(relatedThreshold(pairs, 0.95)).toBe(0.62);
  });

  it("breaks a tie towards the starting value", () => {
    const pairs = [...scored("related", 0.86, 0.9), ...scored("unrelated", 0.5, 0.705)];
    expect(relatedThreshold(pairs, 0.95)).toBe(0.8);
  });

  it("stays below the dedup threshold", () => {
    const pairs = [...scored("related", 0.95), ...scored("unrelated", 0.93)];
    expect(relatedThreshold(pairs, 0.93)).toBeLessThan(0.93);
  });
});

describe("pairsSection", () => {
  const dev = [...scored("duplicate", 0.97, 0.9), ...scored("conflict", 0.931), ...scored("related", 0.8), ...scored("unrelated", 0.4)];
  const test = [...scored("duplicate", 0.99, 0.95, 0.5), ...scored("conflict", 0.94, 0.9), ...scored("related", 0.2), ...scored("unrelated", 0.1)];
  const { section, near } = pairsSection(dev, test, "a".repeat(64));

  it("chooses on dev and measures duplicate recall and false merges on both", () => {
    expect(section.chosen.dedup).toBe(0.935);
    expect(section.dupRecall).toEqual({ dev: 0.5, test: 2 / 3 });
    expect(section.testFalseMerges).toBe(1);
    expect(section.devCounts).toEqual({ duplicate: 2, conflict: 1, related: 1, unrelated: 1 });
    expect(section.devRange["duplicate"]).toEqual({ min: 0.9, max: 0.97 });
    expect(section.percentiles["conflict"]!.p50).toBe(0.931);
  });

  it("counts the dev pairs close to each threshold", () => {
    expect(near.dedup).toBe(0);
    expect(near.related).toBe(1);
  });
});

describe("scorePairs", () => {
  it("is the dot product of each side, embedded one text at a time", async () => {
    const calls: string[][] = [];
    const vectors: Record<string, number[]> = { x: [1, 0], y: [0.6, 0.8] };
    const pairs: Pair[] = [{ id: "p0001", a: "x", b: "y", label: "related" }];
    const result = await scorePairs(async (texts) => {
      calls.push([...texts]);
      return texts.map((t) => new Float32Array(vectors[t]!));
    }, pairs);
    expect(calls).toEqual([["x"], ["y"]]);
    expect(result[0]!.similarity).toBeCloseTo(0.6, 6);
  });
});
