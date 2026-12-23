import { describe, expect, it } from "vitest";
import {
  DEDUP_SIMILARITY,
  MIN_VECTOR_SIMILARITY,
  PROMPT_MARGIN,
  PROMPT_MAX_RESULTS,
  PROMPT_MIN_SIMILARITY,
  RELATED_SIMILARITY,
  classifySimilarity,
  selectPromptRecall,
  type SimilarityMatch,
} from "../../../src/core/ranking/thresholds.ts";

const m = (id: string, similarity: number): SimilarityMatch => ({ id, similarity });
const sims = (matches: readonly SimilarityMatch[]): number[] => matches.map((x) => x.similarity);

describe("calibrated values", () => {
  it("pins the values of the calibration file (change them only with a new calibration)", () => {
    expect({
      DEDUP_SIMILARITY,
      RELATED_SIMILARITY,
      MIN_VECTOR_SIMILARITY,
      PROMPT_MIN_SIMILARITY,
      PROMPT_MARGIN,
      PROMPT_MAX_RESULTS,
    }).toEqual({
      DEDUP_SIMILARITY: 0.97,
      RELATED_SIMILARITY: 0.53,
      MIN_VECTOR_SIMILARITY: 0.46,
      PROMPT_MIN_SIMILARITY: 0.68,
      PROMPT_MARGIN: 0.065,
      PROMPT_MAX_RESULTS: 3,
    });
  });
});

describe("classifySimilarity", () => {
  it.each([
    ["just under dedup", DEDUP_SIMILARITY - 0.0001, "related"],
    ["exactly dedup", DEDUP_SIMILARITY, "duplicate"],
    ["identical", 1, "duplicate"],
    ["just under related", RELATED_SIMILARITY - 0.0001, "unrelated"],
    ["exactly related", RELATED_SIMILARITY, "related"],
    ["zero", 0, "unrelated"],
    ["opposite", -1, "unrelated"],
  ] as const)("%s", (_name, similarity, expected) => {
    expect(classifySimilarity(similarity)).toBe(expected);
  });

  it.each([Number.NaN, 1.0001, -1.0001, Infinity])("throws RangeError for %s", (bad) => {
    expect(() => classifySimilarity(bad)).toThrow(RangeError);
  });

  it("tolerates float rounding just past ±1 (an adapter's cosine of near-parallel vectors)", () => {
    expect(classifySimilarity(1 + 1e-7)).toBe("duplicate");
    expect(classifySimilarity(-1 - 1e-7)).toBe("unrelated");
    expect(selectPromptRecall([m("a", 1 + 1e-7)]).map((x) => x.id)).toEqual(["a"]);
  });
});

describe("selectPromptRecall", () => {
  // The rule's own cases, with their thresholds passed in: calibration must not move them.
  const RULE = { minSimilarity: 0.7, margin: 0.05 };

  it.each([
    ["empty input", [], []],
    ["a single strong match", [0.82], [0.82]],
    ["two near-equal matches inject nothing", [0.82, 0.8, 0.79, 0.78], []],
    // Callers ask for maxResults + 1 neighbours; fewer come back only when the scope holds fewer
    // memories. Then nothing competes with the last one, so the margin holds.
    ["fewer neighbours than asked: everything above the floor", [0.82, 0.8], [0.82, 0.8]],
    ["a clear cluster of two", [0.9, 0.88, 0.6], [0.9, 0.88]],
    ["a single match under the floor", [0.69], []],
    ["a cluster larger than the maximum has no gap inside it", [0.95, 0.94, 0.93, 0.92, 0.5], []],
    ["a cluster of three then a gap", [0.95, 0.94, 0.93, 0.8], [0.95, 0.94, 0.93]],
    ["a top match clearly above the rest", [0.9, 0.8, 0.79], [0.9]],
    ["the cluster ends at the first clear gap", [0.95, 0.85, 0.75, 0.5], [0.95]],
    ["gap exactly the margin counts (float noise tolerated)", [0.85, 0.8, 0.79, 0.78], [0.85]],
    ["selected cluster below the floor is rejected", [0.69, 0.5], []],
    ["unsorted input is sorted first", [0.6, 0.88, 0.9], [0.9, 0.88]],
  ] as const)("%s", (_name, input, expected) => {
    const matches = input.map((s, i) => m(`id-${i}`, s));
    expect(sims(selectPromptRecall(matches, RULE))).toEqual(expected);
  });

  it("defaults to the calibrated floor and margin", () => {
    expect(selectPromptRecall([m("a", PROMPT_MIN_SIMILARITY)])).toHaveLength(1);
    expect(selectPromptRecall([m("a", PROMPT_MIN_SIMILARITY - 0.001)])).toEqual([]);
    expect(selectPromptRecall([m("a", 0.9), m("b", 0.9 - PROMPT_MARGIN)])).toHaveLength(1);
    // Too close to the next candidate, and so is each one after it: nothing.
    const close = [0, 1, 2, 3].map((i) => m(`c${i}`, 0.9 - (i * PROMPT_MARGIN) / 2));
    expect(selectPromptRecall(close)).toEqual([]);
  });

  it("breaks similarity ties by id ascending", () => {
    const out = selectPromptRecall([m("b", 0.9), m("a", 0.9), m("c", 0.5)]);
    expect(out.map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("honours option overrides", () => {
    const matches = [m("a", 0.6), m("b", 0.3)];
    expect(selectPromptRecall(matches)).toEqual([]);
    expect(selectPromptRecall(matches, { minSimilarity: 0.5 }).map((x) => x.id)).toEqual(["a"]);
    expect(selectPromptRecall([m("a", 0.9), m("b", 0.88), m("c", 0.2)], { maxResults: 1 })).toEqual([]);
    expect(selectPromptRecall([m("a", 0.9), m("b", 0.88), m("c", 0.875), m("d", 0.87)], { margin: 0.01 }).length).toBe(1);
  });

  it("does not mutate its input", () => {
    const input = Object.freeze([Object.freeze(m("b", 0.7)), Object.freeze(m("a", 0.9))]);
    expect(() => selectPromptRecall(input)).not.toThrow();
  });

  it.each([Number.NaN, 2, -2])("throws RangeError for similarity %s", (bad) => {
    expect(() => selectPromptRecall([m("a", bad)])).toThrow(RangeError);
  });
});
